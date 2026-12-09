package telemetry

import (
	"context"
	"testing"

	"go.opentelemetry.io/otel/attribute"
)

func TestOperationIDOnRunnerAndServerSpans(t *testing.T) {
	metrics, exporter := recording(t)
	_, end := metrics.StartRunner(context.Background(), Identity{Tenant: "tenant", Run: "run", Operation: "op_1"}, "verify")
	end()
	ctx, endRPC := metrics.StartRPC(context.Background(), "StartOperation", true)
	SetOperationID(ctx, "rpc-9")
	endRPC(Success)
	ctx, endOther := metrics.StartRPC(context.Background(), "PrepareWorkspace", true)
	SetOperationID(ctx, "bad id")
	endOther(Success)
	spans := exporter.GetSpans()
	var operation, server, prepare bool
	for _, span := range spans {
		values := map[string]string{}
		for _, attr := range span.Attributes {
			if attr.Value.Type() == attribute.STRING {
				values[string(attr.Key)] = attr.Value.AsString()
			}
		}
		switch span.Name {
		case "holdfast.runner.operation":
			operation = true
			if values["holdfast.operation_id"] != "op_1" || values["forge.operation.id"] != "op_1" || values["holdfast.tool_kind"] != "verify" {
				t.Fatalf("runner attributes: %#v", values)
			}
		case "holdfast.runner.server/StartOperation":
			server = true
			if values["holdfast.operation_id"] != "rpc-9" || values["rpc.method"] != "StartOperation" {
				t.Fatalf("server attributes: %#v", values)
			}
		case "holdfast.runner.server/PrepareWorkspace":
			prepare = true
			if _, ok := values["holdfast.operation_id"]; ok {
				t.Fatalf("invalid id was recorded: %#v", values)
			}
		}
	}
	if !operation || !server || !prepare {
		t.Fatalf("missing spans: %+v", spans)
	}
}
