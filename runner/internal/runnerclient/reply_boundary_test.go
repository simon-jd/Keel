package runnerclient

import (
	"context"
	"errors"
	"testing"
	"time"

	"holdfast/runner/internal/runner"
	pb "holdfast/runner/proto/runner/v1"
)

func TestTerminalInspectFaultPrecedesReplyAndFollowsCommit(t *testing.T) {
	e, b := engineFixture(t)
	ctx := context.Background()
	if _, err := e.PrepareWorkspace(ctx, runner.PrepareRequest{WorkspaceRequest: b, SourceID: "source", ProfileID: "python"}); err != nil {
		t.Fatal(err)
	}
	req := operationRequest(b, "reply-boundary")
	if _, err := e.StartOperation(ctx, req); err != nil {
		t.Fatal(err)
	}
	injected := errors.New("reply interrupted")
	inspect := runner.InspectRequest{WorkspaceRequest: b, OperationID: req.OperationID}
	var receipt string
	s := rpcServer{service: e, fault: func(point string, scoped runner.OperationRequest) error {
		if point != "after_terminal_commit" || scoped.OperationID != req.OperationID || scoped.WorkspaceID != b.WorkspaceID {
			t.Fatalf("wrong boundary or scope: %s", point)
		}
		op, err := e.InspectOperation(ctx, inspect)
		if err != nil || !op.Status.Terminal() || op.Receipt.SHA256 == "" {
			t.Fatal("uncommitted operation at reply boundary", err)
		}
		receipt = op.Receipt.SHA256
		return injected
	}}
	wire := &pb.InspectOperationRequest{Binding: binding(b), OperationId: id(req.OperationID)}
	deadline := time.Now().Add(5 * time.Second)
	for {
		res, err := s.InspectOperation(ctx, wire)
		if errors.Is(err, injected) {
			if res != nil {
				t.Fatal("terminal reply escaped armed fault")
			}
			break
		}
		if err != nil || res.Status == pb.OperationStatus_OPERATION_STATUS_SUCCEEDED || time.Now().After(deadline) {
			t.Fatalf("terminal reply without fault: %v %v", res, err)
		}
		time.Sleep(time.Millisecond)
	}
	s.fault = nil
	res, err := s.InspectOperation(ctx, wire)
	if err != nil || res.Receipt.Sha256 != receipt {
		t.Fatal("unarmed replay lost committed receipt", err)
	}
}
