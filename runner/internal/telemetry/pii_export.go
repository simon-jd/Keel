package telemetry

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"io"
	"math"
	"net"
	"net/http"
	"net/url"
	"regexp"
	"strings"
	"time"
	"unicode/utf8"

	"go.opentelemetry.io/otel/attribute"
	sdktrace "go.opentelemetry.io/otel/sdk/trace"
	"go.opentelemetry.io/otel/sdk/trace/tracetest"
)

const (
	piiMaxBodyBytes = 65_536
	piiMaxTextBytes = 49_152
	piiMaxItems     = 128
	piiMaxTextChars = 4096
	piiDeadline     = 200 * time.Millisecond
)

// piiItem is one whitelisted string sent to the sidecar. The id is the batch index.
type piiItem struct {
	ID   string `json:"id"`
	Text string `json:"text"`
}

var (
	operationIDPattern = regexp.MustCompile(`^[A-Za-z0-9_-]{1,128}$`)
	uuidPattern        = regexp.MustCompile(`(?i)^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$`)
	callIDPattern      = regexp.MustCompile(`(?i)^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}:[0-9]+$`)
	modelPattern       = regexp.MustCompile(`^[a-zA-Z0-9][a-zA-Z0-9._:/-]{0,127}$`)
)

// operationListOK accepts one id or a comma-separated list of at most 16.
// Go's RE2 rejects a nested {1,128} repeated {0,15}, so the list is checked in code.
func operationListOK(value string) bool {
	parts := strings.Split(value, ",")
	if len(parts) == 0 || len(parts) > 16 {
		return false
	}
	for _, part := range parts {
		if !operationIDPattern.MatchString(part) {
			return false
		}
	}
	return true
}

func stringAllowed(key, value string) bool {
	switch key {
	case "gen_ai.system", "gen_ai.provider.name":
		switch value {
		case "openai", "anthropic", "openaiCompatible", "azureCommercial":
			return true
		}
	case "holdfast.cost_status":
		return value == "known" || value == "unknown"
	case "gen_ai.operation.name":
		return value == "chat" || value == "execute_tool" || value == "retrieval"
	case "error.type":
		return value == "operation_failed"
	case "gen_ai.request.model":
		return modelPattern.MatchString(value)
	case "holdfast.run_id", "holdfast.session_id":
		return uuidPattern.MatchString(value)
	case "holdfast.call_id":
		return callIDPattern.MatchString(value)
	case "holdfast.operation_id":
		return operationListOK(value)
	case "rpc.method":
		switch value {
		case "PrepareWorkspace", "AdoptWorkspace", "StartOperation", "InspectOperation", "CancelOperation", "StopWorkspace", "SealSnapshot", "ReleaseWorkspace", "other":
			return true
		}
	case "holdfast.tool_kind":
		switch value {
		case "list_files", "read_file", "search", "apply_patch", "run_command", "get_diff", "hash_files", "finish", "verify", "verify_target", "verify_regression", "baseline", "stop", "adopt", "prepare", "release":
			return true
		}
	}
	return false
}

func keepAttribute(kv attribute.KeyValue) (attribute.KeyValue, bool) {
	key := string(kv.Key)
	switch kv.Value.Type() {
	case attribute.INT64:
		n := kv.Value.AsInt64()
		if n < 0 {
			return attribute.KeyValue{}, false
		}
		switch key {
		case "gen_ai.usage.input_tokens", "gen_ai.usage.output_tokens", "holdfast.attempt_count", "holdfast.unknown_attempt_count", "holdfast.cost_usd":
			return kv, true
		}
	case attribute.FLOAT64:
		f := kv.Value.AsFloat64()
		if key == "holdfast.cost_usd" && !math.IsNaN(f) && !math.IsInf(f, 0) && f >= 0 {
			return kv, true
		}
	case attribute.STRING:
		if stringAllowed(key, kv.Value.AsString()) {
			return kv, true
		}
	}
	return attribute.KeyValue{}, false
}

func projectAttributes(attrs []attribute.KeyValue) []attribute.KeyValue {
	out := make([]attribute.KeyValue, 0, len(attrs))
	for _, attr := range attrs {
		if kept, ok := keepAttribute(attr); ok {
			out = append(out, kept)
		}
	}
	return out
}

func projectStub(span sdktrace.ReadOnlySpan) tracetest.SpanStub {
	stub := tracetest.SpanStubFromReadOnlySpan(span)
	stub.Attributes = projectAttributes(stub.Attributes)
	stub.Events = nil
	stub.Links = nil
	stub.Status.Description = ""
	return stub
}

type piiExporter struct {
	next   sdktrace.SpanExporter
	rawURL string
	client *http.Client
}

func newPIIExporter(next sdktrace.SpanExporter, endpoint string) (sdktrace.SpanExporter, error) {
	if err := validatePIIEndpoint(endpoint); err != nil {
		return nil, err
	}
	dialer := &net.Dialer{Timeout: piiDeadline}
	return &piiExporter{
		next:   next,
		rawURL: endpoint,
		client: &http.Client{
			Timeout: piiDeadline,
			CheckRedirect: func(*http.Request, []*http.Request) error {
				return errors.New("redirect refused")
			},
			Transport: &http.Transport{
				Proxy: nil,
				DialContext: func(ctx context.Context, network, addr string) (net.Conn, error) {
					if network != "tcp" && network != "tcp4" {
						return nil, errors.New("pii sidecar dial is limited to tcp")
					}
					host, port, err := net.SplitHostPort(addr)
					if err != nil || host != "127.0.0.1" {
						return nil, errors.New("pii sidecar dial is limited to 127.0.0.1")
					}
					return dialer.DialContext(ctx, "tcp4", net.JoinHostPort("127.0.0.1", port))
				},
			},
		},
	}, nil
}

func (e *piiExporter) Shutdown(ctx context.Context) error { return e.next.Shutdown(ctx) }

func (e *piiExporter) ExportSpans(ctx context.Context, spans []sdktrace.ReadOnlySpan) error {
	stubs := make(tracetest.SpanStubs, 0, len(spans))
	for _, span := range spans {
		stubs = append(stubs, projectStub(span))
	}
	type pos struct {
		span int
		key  attribute.Key
	}
	type chunk struct {
		items     []piiItem
		positions []pos
		text      int
		body      int
	}
	// Requests stay within the sidecar limits (items, text bytes, body bytes). An empty or over-long value is
	// dropped alone. The first failed request ends redaction for the batch: its strings and every later
	// request's strings are dropped, so a slow sidecar costs one deadline, not one per request.
	emptyBody := len(`{"items":[]}`)
	encoded := func(item piiItem) int {
		raw, err := json.Marshal(item)
		if err != nil {
			return piiMaxBodyBytes + 1
		}
		return len(raw) + 1
	}
	var chunks []chunk
	current := chunk{body: emptyBody}
	for index, stub := range stubs {
		for _, attr := range stub.Attributes {
			if attr.Value.Type() != attribute.STRING {
				continue
			}
			text := attr.Value.AsString()
			if text == "" || utf8.RuneCountInString(text) > piiMaxTextChars {
				continue
			}
			item := piiItem{ID: itoa(len(current.items)), Text: text}
			if len(current.items) >= piiMaxItems || current.text+len(text) > piiMaxTextBytes || current.body+encoded(item) > piiMaxBodyBytes {
				chunks = append(chunks, current)
				current = chunk{body: emptyBody}
				item.ID = "0"
			}
			current.items = append(current.items, item)
			current.positions = append(current.positions, pos{span: index, key: attr.Key})
			current.text += len(text)
			current.body += encoded(item)
		}
	}
	if len(current.items) > 0 {
		chunks = append(chunks, current)
	}
	redacted := make([]map[attribute.Key]string, len(stubs))
	for _, part := range chunks {
		result, ok := e.redact(part.items)
		if !ok {
			break
		}
		for i, item := range result {
			at := part.positions[i]
			if redacted[at.span] == nil {
				redacted[at.span] = map[attribute.Key]string{}
			}
			redacted[at.span][at.key] = item.Text
		}
	}
	for i := range stubs {
		out := make([]attribute.KeyValue, 0, len(stubs[i].Attributes))
		for _, attr := range stubs[i].Attributes {
			if attr.Value.Type() != attribute.STRING {
				out = append(out, attr)
				continue
			}
			if text, ok := redacted[i][attr.Key]; ok {
				out = append(out, attribute.String(string(attr.Key), text))
			}
		}
		stubs[i].Attributes = projectAttributes(out)
	}
	return e.next.ExportSpans(ctx, stubs.Snapshots())
}

func itoa(n int) string {
	if n == 0 {
		return "0"
	}
	var buf [16]byte
	i := len(buf)
	for n > 0 {
		i--
		buf[i] = byte('0' + n%10)
		n /= 10
	}
	return string(buf[i:])
}

func (e *piiExporter) redact(items []piiItem) ([]piiItem, bool) {
	payload, err := json.Marshal(struct {
		Items []piiItem `json:"items"`
	}{Items: items})
	if err != nil || len(payload) > piiMaxBodyBytes {
		return nil, false
	}
	ctx, cancel := context.WithTimeout(context.Background(), piiDeadline)
	defer cancel()
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, e.rawURL, bytes.NewReader(payload))
	if err != nil {
		return nil, false
	}
	req.Header.Set("Content-Type", "application/json")
	res, err := e.client.Do(req)
	if err != nil {
		return nil, false
	}
	defer res.Body.Close()
	media := strings.TrimSpace(strings.Split(res.Header.Get("Content-Type"), ";")[0])
	if res.StatusCode != http.StatusOK || media != "application/json" {
		return nil, false
	}
	body, err := io.ReadAll(io.LimitReader(res.Body, piiMaxBodyBytes+1))
	if err != nil || len(body) > piiMaxBodyBytes || !utf8.Valid(body) {
		return nil, false
	}
	var parsed map[string]json.RawMessage
	if err = json.Unmarshal(body, &parsed); err != nil || len(parsed) != 1 {
		return nil, false
	}
	rawItems, ok := parsed["items"]
	if !ok {
		return nil, false
	}
	var rows []map[string]json.RawMessage
	if err = json.Unmarshal(rawItems, &rows); err != nil || len(rows) != len(items) {
		return nil, false
	}
	out := make([]piiItem, len(items))
	for i, row := range rows {
		if len(row) != 2 {
			return nil, false
		}
		idRaw, idOK := row["id"]
		textRaw, textOK := row["text"]
		if !idOK || !textOK {
			return nil, false
		}
		var id, text string
		if err = json.Unmarshal(idRaw, &id); err != nil || id != items[i].ID {
			return nil, false
		}
		if err = json.Unmarshal(textRaw, &text); err != nil || utf8.RuneCountInString(text) > piiMaxTextChars {
			return nil, false
		}
		out[i] = piiItem{ID: id, Text: text}
	}
	return out, true
}

func validatePIIEndpoint(raw string) error {
	u, err := url.Parse(raw)
	if err != nil || u.Scheme != "http" || u.User != nil || u.Hostname() != "127.0.0.1" || u.RawQuery != "" || u.Fragment != "" || u.Path != "/redact" {
		if err == nil && u.Path != "/redact" && u.Scheme == "http" {
			return errors.New("pii endpoint path must be /redact")
		}
		return errors.New("pii endpoint must be http://127.0.0.1/redact")
	}
	return nil
}

func validateOTLPEndpoint(raw string) error {
	u, err := url.Parse(raw)
	if err != nil {
		return errors.New("otlp endpoint must use 127.0.0.1")
	}
	if u.User != nil || u.Hostname() != "127.0.0.1" {
		return errors.New("otlp endpoint host must be 127.0.0.1")
	}
	if u.Scheme != "http" && u.Scheme != "https" {
		return errors.New("otlp endpoint must be http or https on 127.0.0.1")
	}
	if u.RawQuery != "" {
		return errors.New("otlp endpoint must not include a query")
	}
	if u.Fragment != "" {
		return errors.New("otlp endpoint must not include a fragment")
	}
	if !strings.HasSuffix(u.Path, "/v1/traces") {
		return errors.New("otlp endpoint path must end with /v1/traces")
	}
	return nil
}

// ValidateTraceEndpoints accepts both endpoints empty, or a numeric-loopback pair.
// An OTLP endpoint without a PII endpoint is refused.
func ValidateTraceEndpoints(otlp, pii string) error {
	if otlp == "" && pii == "" {
		return nil
	}
	if otlp == "" {
		return errors.New("otlp traces endpoint is required with a pii endpoint")
	}
	if pii == "" {
		return errors.New("pii endpoint is required with an otlp traces endpoint")
	}
	if err := validateOTLPEndpoint(otlp); err != nil {
		return err
	}
	return validatePIIEndpoint(pii)
}
