package runner

import (
	"context"
	"encoding/json"
	"errors"
	"strings"
	"testing"

	"holdfast/runner/internal/domain"
	"holdfast/runner/internal/sandbox"
)

func TestOfflineOperatorClosureRequiresExactUnstartedContainer(t *testing.T) {
	ctx := context.Background()
	var observed sandbox.Job
	var inspectErr error
	inspectCalls := 0
	failPublication := false
	backend := &sandbox.TestBackend{InspectFunc: func(context.Context, string) (sandbox.Job, error) {
		inspectCalls++
		return observed, inspectErr
	}}
	e, _, b := fixture(t, func(point string) error {
		if failPublication && point == "after_receipt_before_commit" {
			return errors.New("publication interrupted")
		}
		return nil
	}, backend)
	req := request(b, "operator-case", "run_command", CommandArgs{Command: []string{"fixture"}}, 1)
	tree, err := e.readTree(ctx, e.workspacePath(b.WorkspaceID))
	if err != nil {
		t.Fatal(err)
	}
	id := strings.Repeat("c", 64)
	name := e.operationRecord(req, "").JobID
	op := Operation{Request: req, BeforeHash: treeHash(tree), JobID: name}
	policy, err := (sandbox.LogPolicy{}).Normalize()
	if err != nil {
		t.Fatal(err)
	}
	if _, _, err = e.journal.reserve(ctx, op, &policy); err != nil {
		t.Fatal(err)
	}
	if _, err = e.journal.db.Exec("UPDATE operations SET status=?,docker_start_intent=1,dispatch_started=1 WHERE id=?", Unknown, req.OperationID); err != nil {
		t.Fatal(err)
	}
	if _, err = e.journal.db.Exec("UPDATE operation_logs SET container_id=? WHERE operation_id=?", id, req.OperationID); err != nil {
		t.Fatal(err)
	}
	target := InspectRequest{WorkspaceRequest: b, OperationID: req.OperationID}
	good := sandbox.Job{ID: name, ContainerID: id, ContainerName: "/" + name, OperationID: req.OperationID, StrictLogs: true}
	marker, reason := strings.Repeat("a", 64), "matrix after_start_intent"
	changes := []struct {
		name   string
		change func(*sandbox.Job)
	}{
		{"wrong label", func(j *sandbox.Job) { j.OperationID = "other" }},
		{"different id", func(j *sandbox.Job) { j.ContainerID = strings.Repeat("d", 64) }},
		{"different name", func(j *sandbox.Job) { j.ContainerName = "/other" }},
		{"wrong log driver", func(j *sandbox.Job) { j.StrictLogs = false }},
		{"has started", func(j *sandbox.Job) { j.Started = true }},
		{"is running", func(j *sandbox.Job) { j.Running = true }},
	}
	unresolved := func() {
		t.Helper()
		w, err := e.journal.workspace(ctx, b.WorkspaceID)
		if err != nil || w.ActiveOperation != req.OperationID {
			t.Fatalf("lost original operation: %v %v", w, err)
		}
		o, err := e.journal.operation(ctx, req.OperationID)
		if err != nil || o.Status != Unknown || o.Receipt.SHA256 != "" {
			t.Fatalf("unexpected disposition: %v %v", o, err)
		}
	}
	for _, change := range changes {
		t.Run(change.name, func(t *testing.T) {
			observed = good
			change.change(&observed)
			if _, err := e.CloseOperatorIncident(ctx, target, marker, reason); !errors.Is(err, domain.ErrReconciliation) {
				t.Fatal(err)
			}
			unresolved()
		})
	}
	observed = good
	inspectErr = sandbox.ErrJobNotFound
	if _, err = e.CloseOperatorIncident(ctx, target, marker, reason); !errors.Is(err, inspectErr) {
		t.Fatalf("missing container: %v", err)
	}
	unresolved()
	inspectErr = nil
	for _, bad := range []string{"", "   ", "multi\nline", strings.Repeat("x", 201)} {
		if _, err = e.CloseOperatorIncident(ctx, target, marker, bad); !errors.Is(err, domain.ErrInvalid) {
			t.Fatalf("invalid reason: %v", err)
		}
	}
	failPublication = true
	if _, err = e.CloseOperatorIncident(ctx, target, marker, reason); !errors.Is(err, domain.ErrReconciliation) {
		t.Fatalf("publication failure: %v", err)
	}
	unresolved()
	failPublication = false
	closed, err := e.CloseOperatorIncident(ctx, target, marker, reason)
	if err != nil || closed.Status != Cancelled || closed.Receipt.SHA256 == "" {
		t.Fatalf("verified closure: %v %v", closed, err)
	}
	var result sandbox.Job
	if err = json.Unmarshal(closed.Result, &result); err != nil || !result.OperatorClosed || result.NeverStarted || result.OperatorMarker != marker {
		t.Fatalf("operator evidence: %s", closed.Result)
	}
	before := inspectCalls
	replay, err := e.CloseOperatorIncident(ctx, target, marker, reason)
	if err != nil || replay.Receipt != closed.Receipt || before != inspectCalls {
		t.Fatalf("operator replay: %v", err)
	}
	if _, err = e.CloseOperatorIncident(ctx, target, strings.Repeat("b", 64), reason); !errors.Is(err, domain.ErrConflict) {
		t.Fatalf("wrong replay: %v", err)
	}
}
