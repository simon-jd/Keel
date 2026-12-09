package runnerclient

import (
	"context"
	"path/filepath"
	"sync"
	"testing"

	"holdfast/runner/internal/runner"
	"holdfast/runner/internal/telemetry"

	"go.opentelemetry.io/otel/attribute"
	sdktrace "go.opentelemetry.io/otel/sdk/trace"
	"go.opentelemetry.io/otel/trace"
)

// spanProbe records, per RPC, the holdfast.operation_id the server interceptor
// put on the active server span before the service ran.
type spanProbe struct {
	runner.Service
	mu   sync.Mutex
	seen map[string]string
}

func (p *spanProbe) record(ctx context.Context, method string) {
	value := "<none>"
	if span, ok := trace.SpanFromContext(ctx).(sdktrace.ReadOnlySpan); ok {
		for _, attr := range span.Attributes() {
			if attr.Key == "holdfast.operation_id" && attr.Value.Type() == attribute.STRING {
				value = attr.Value.AsString()
			}
		}
	} else {
		value = "<not recording>"
	}
	p.mu.Lock()
	p.seen[method] = value
	p.mu.Unlock()
}

func (p *spanProbe) PrepareWorkspace(ctx context.Context, r runner.PrepareRequest) (runner.Workspace, error) {
	p.record(ctx, "PrepareWorkspace")
	return p.Service.PrepareWorkspace(ctx, r)
}

func (p *spanProbe) StartOperation(ctx context.Context, r runner.OperationRequest) (runner.Operation, error) {
	p.record(ctx, "StartOperation")
	return p.Service.StartOperation(ctx, r)
}

func (p *spanProbe) InspectOperation(ctx context.Context, r runner.InspectRequest) (runner.Operation, error) {
	p.record(ctx, "InspectOperation")
	return p.Service.InspectOperation(ctx, r)
}

func (p *spanProbe) CancelOperation(ctx context.Context, r runner.InspectRequest) (runner.Operation, error) {
	p.record(ctx, "CancelOperation")
	return p.Service.CancelOperation(ctx, r)
}

func TestServerInterceptorPutsOperationIDOnServerSpans(t *testing.T) {
	e, r := engineFixture(t)
	metrics, err := telemetry.Setup(context.Background(), "holdfast-runner-test", "")
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = metrics.Shutdown(context.Background()) })
	probe := &spanProbe{Service: e, seen: map[string]string{}}
	socket := filepath.Join(shortDir(t), "runner.sock")
	server, err := Serve(ServerConfig{UnixSocket: socket, Telemetry: metrics}, probe)
	if err != nil {
		t.Fatal(err)
	}
	defer closeServer(t, server)
	client, err := Dial(context.Background(), ClientConfig{UnixSocket: socket})
	if err != nil {
		t.Fatal(err)
	}
	defer client.Close()
	if _, err = client.PrepareWorkspace(context.Background(), runner.PrepareRequest{WorkspaceRequest: r, SourceID: "source", ProfileID: "python"}); err != nil {
		t.Fatalf("prepare: %v", err)
	}
	if _, err = client.StartOperation(context.Background(), operationRequest(r, "op-start_1")); err != nil {
		t.Fatalf("start: %v", err)
	}
	// Inspect and cancel may legitimately fail for the service; the interceptor runs first either way.
	_, _ = client.InspectOperation(context.Background(), runner.InspectRequest{WorkspaceRequest: r, OperationID: "op-start_1"})
	_, _ = client.CancelOperation(context.Background(), runner.InspectRequest{WorkspaceRequest: r, OperationID: "op-cancel_2"})
	probe.mu.Lock()
	defer probe.mu.Unlock()
	want := map[string]string{
		"PrepareWorkspace": "<none>",
		"StartOperation":   "op-start_1",
		"InspectOperation": "op-start_1",
		"CancelOperation":  "op-cancel_2",
	}
	for method, id := range want {
		if got, ok := probe.seen[method]; !ok || got != id {
			t.Fatalf("%s server span holdfast.operation_id = %q (seen %v), want %q", method, got, ok, id)
		}
	}
}
