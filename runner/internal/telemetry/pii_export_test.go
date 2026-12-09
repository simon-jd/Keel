package telemetry

import (
	"context"
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"go.opentelemetry.io/otel/attribute"
	sdktrace "go.opentelemetry.io/otel/sdk/trace"
	"go.opentelemetry.io/otel/sdk/trace/tracetest"
	"go.opentelemetry.io/otel/trace"
)

func piiSpans(attrs ...attribute.KeyValue) []sdktrace.ReadOnlySpan {
	return tracetest.SpanStubs{{
		Name: "llm",
		SpanContext: trace.NewSpanContext(trace.SpanContextConfig{
			TraceID:    trace.TraceID{1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16},
			SpanID:     trace.SpanID{1, 2, 3, 4, 5, 6, 7, 8},
			TraceFlags: trace.FlagsSampled,
		}),
		Attributes: attrs,
	}}.Snapshots()
}

func attrValue(spans []tracetest.SpanStub, key string) (string, bool) {
	for _, span := range spans {
		for _, attr := range span.Attributes {
			if string(attr.Key) == key && attr.Value.Type() == attribute.STRING {
				return attr.Value.AsString(), true
			}
		}
	}
	return "", false
}

func intValue(spans []tracetest.SpanStub, key string) (int64, bool) {
	for _, span := range spans {
		for _, attr := range span.Attributes {
			if string(attr.Key) == key {
				return attr.Value.AsInt64(), true
			}
		}
	}
	return 0, false
}

func TestPIIExporterFailClosed(t *testing.T) {
	op := strings.Repeat("a", 64)
	secret := "secret-token-DO-NOT-EXPORT"
	cases := []struct {
		name    string
		handler http.HandlerFunc
		keep    bool
	}{
		{name: "ok", keep: true, handler: func(w http.ResponseWriter, r *http.Request) {
			body, _ := io.ReadAll(io.LimitReader(r.Body, 1<<20))
			if strings.Contains(string(body), secret) {
				t.Errorf("raw text reached the sidecar")
			}
			w.Header().Set("Content-Type", "application/json")
			_, _ = w.Write(body)
		}},
		{name: "timeout", handler: func(w http.ResponseWriter, r *http.Request) {
			time.Sleep(500 * time.Millisecond)
			w.Header().Set("Content-Type", "application/json")
			_, _ = io.Copy(w, r.Body)
		}},
		{name: "bad-json", handler: func(w http.ResponseWriter, _ *http.Request) {
			w.Header().Set("Content-Type", "application/json")
			_, _ = w.Write([]byte("{"))
		}},
		{name: "wrong-ids", handler: func(w http.ResponseWriter, r *http.Request) {
			var req struct {
				Items []piiItem `json:"items"`
			}
			_ = json.NewDecoder(r.Body).Decode(&req)
			for i := range req.Items {
				req.Items[i].ID = "other"
			}
			w.Header().Set("Content-Type", "application/json")
			_ = json.NewEncoder(w).Encode(req)
		}},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			server := httptest.NewServer(tc.handler)
			t.Cleanup(server.Close)
			sink := &captureExporter{}
			exporter, err := newPIIExporter(sink, server.URL+"/redact")
			if err != nil {
				t.Fatal(err)
			}
			err = exporter.ExportSpans(context.Background(), piiSpans(
				attribute.String("holdfast.operation_id", op),
				attribute.String("prompt", secret),
				attribute.Int64("holdfast.attempt_count", 4),
			))
			if err != nil {
				t.Fatal(err)
			}
			got, ok := attrValue(sink.spans, "holdfast.operation_id")
			if tc.keep {
				if !ok || got != op {
					t.Fatalf("operation id = %q ok=%v", got, ok)
				}
			} else if ok {
				t.Fatalf("string attribute survived failure: %s", got)
			}
			if _, secretKept := attrValue(sink.spans, "prompt"); secretKept {
				t.Fatal("non-whitelist string exported")
			}
			n, ok := intValue(sink.spans, "holdfast.attempt_count")
			if !ok || n != 4 {
				t.Fatalf("number = %d ok=%v", n, ok)
			}
		})
	}
}

// bigBatch is 30 spans with 16-id lists (60 KB of text) plus 200 spans with short ids: over every sidecar limit at once.
func bigBatch() (tracetest.SpanStubs, []string) {
	stubs := make(tracetest.SpanStubs, 0, 230)
	want := make([]string, 0, 230)
	for i := 0; i < 230; i++ {
		id := "op-" + itoa(i)
		if i < 30 {
			parts := make([]string, 16)
			for k := range parts {
				parts[k] = (itoa(i) + "-" + itoa(k) + strings.Repeat("b", 128))[:128]
			}
			id = strings.Join(parts, ",")
		}
		want = append(want, id)
		stubs = append(stubs, tracetest.SpanStub{
			Name: "tool",
			SpanContext: trace.NewSpanContext(trace.SpanContextConfig{
				TraceID:    trace.TraceID{9},
				SpanID:     trace.SpanID{byte(i / 256), byte(i % 256), 1},
				TraceFlags: trace.FlagsSampled,
			}),
			Attributes: []attribute.KeyValue{
				attribute.String("holdfast.operation_id", id),
				attribute.String("rpc.method", "StartOperation"),
				attribute.Int64("holdfast.attempt_count", int64(i+1)),
			},
		})
	}
	return stubs, want
}

// Break: a batch over the sidecar limits used to lose every string of every span.
func TestPIIExporterSplitsBatchesWithinLimits(t *testing.T) {
	var bodies [][]byte
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		body, _ := io.ReadAll(r.Body)
		bodies = append(bodies, body)
		w.Header().Set("Content-Type", "application/json")
		_, _ = w.Write(body)
	}))
	t.Cleanup(server.Close)
	stubs, want := bigBatch()
	sink := &captureExporter{}
	exporter, err := newPIIExporter(sink, server.URL+"/redact")
	if err != nil {
		t.Fatal(err)
	}
	if err = exporter.ExportSpans(context.Background(), stubs.Snapshots()); err != nil {
		t.Fatal(err)
	}
	if len(bodies) < 3 {
		t.Fatalf("requests = %d, want the batch split", len(bodies))
	}
	for _, body := range bodies {
		var parsed struct{ Items []piiItem }
		if err = json.Unmarshal(body, &parsed); err != nil {
			t.Fatal(err)
		}
		text := 0
		for _, item := range parsed.Items {
			text += len(item.Text)
		}
		if len(body) > piiMaxBodyBytes || len(parsed.Items) > piiMaxItems || text > piiMaxTextBytes {
			t.Fatalf("request over limits: body=%d items=%d text=%d", len(body), len(parsed.Items), text)
		}
	}
	if len(sink.spans) != len(want) {
		t.Fatalf("spans = %d", len(sink.spans))
	}
	for i, span := range sink.spans {
		got, ok := attrValue([]tracetest.SpanStub{span}, "holdfast.operation_id")
		if !ok || got != want[i] {
			t.Fatalf("span %d operation id = %q ok=%v", i, got, ok)
		}
		if method, ok := attrValue([]tracetest.SpanStub{span}, "rpc.method"); !ok || method != "StartOperation" {
			t.Fatalf("span %d rpc.method = %q ok=%v", i, method, ok)
		}
	}
}

// Break: after a failed request no later request may run and no unredacted string may survive; numbers stay.
func TestPIIExporterStopsAtFirstFailedRequest(t *testing.T) {
	var bodies [][]byte
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		body, _ := io.ReadAll(r.Body)
		bodies = append(bodies, body)
		if len(bodies) == 2 {
			w.WriteHeader(http.StatusServiceUnavailable)
			return
		}
		w.Header().Set("Content-Type", "application/json")
		_, _ = w.Write(body)
	}))
	t.Cleanup(server.Close)
	stubs, want := bigBatch()
	sink := &captureExporter{}
	exporter, err := newPIIExporter(sink, server.URL+"/redact")
	if err != nil {
		t.Fatal(err)
	}
	if err = exporter.ExportSpans(context.Background(), stubs.Snapshots()); err != nil {
		t.Fatal(err)
	}
	if len(bodies) != 2 {
		t.Fatalf("requests = %d, want 2 (stop after the failure)", len(bodies))
	}
	var first struct{ Items []piiItem }
	if err = json.Unmarshal(bodies[0], &first); err != nil {
		t.Fatal(err)
	}
	sent := map[string]bool{}
	for _, item := range first.Items {
		sent[item.Text] = true
	}
	kept, dropped := 0, 0
	for i, span := range sink.spans {
		got, ok := attrValue([]tracetest.SpanStub{span}, "holdfast.operation_id")
		switch {
		case ok && got == want[i] && sent[got]:
			kept++
		case !ok && !sent[want[i]]:
			dropped++
		default:
			t.Fatalf("span %d operation id = %q ok=%v (in first request: %v)", i, got, ok, sent[want[i]])
		}
		if n, ok := intValue([]tracetest.SpanStub{span}, "holdfast.attempt_count"); !ok || n != int64(i+1) {
			t.Fatalf("span %d number dropped", i)
		}
	}
	if kept == 0 || dropped == 0 {
		t.Fatalf("kept=%d dropped=%d", kept, dropped)
	}
}

type captureExporter struct{ spans []tracetest.SpanStub }

func (c *captureExporter) ExportSpans(_ context.Context, spans []sdktrace.ReadOnlySpan) error {
	c.spans = append(c.spans, tracetest.SpanStubsFromReadOnlySpans(spans)...)
	return nil
}
func (c *captureExporter) Shutdown(context.Context) error { return nil }
