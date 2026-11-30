package runner

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"sync/atomic"
	"testing"
	"time"

	"holdfast/runner/internal/domain"
	"holdfast/runner/internal/sandbox"
)

type startIntentFixture struct{ *sandbox.TestBackend }

func (startIntentFixture) EnforcesStartIntent() bool { return true }

func TestDispatchGapRequiresCancellationAndDurableStartEvidence(t *testing.T) {
	for _, tc := range []struct {
		name                      string
		intent, cancel, useCancel bool
		inspectErr                error
		status                    Status
	}{
		{"inspect_persisted_cancel", false, true, false, fmt.Errorf("inspect: %w", sandbox.ErrJobNotFound), Cancelled},
		{"cancel_operation", false, false, true, sandbox.ErrJobNotFound, Cancelled},
		{"uncancelled", false, false, false, sandbox.ErrJobNotFound, Unknown},
		{"start_intent", true, true, false, sandbox.ErrJobNotFound, Unknown},
		{"backend_unavailable", false, true, false, sandbox.ErrUnavailable, Unknown},
		{"created_without_removal_proof", false, true, false, nil, Unknown},
	} {
		t.Run(tc.name, func(t *testing.T) {
			ctx := context.Background()
			backend := &sandbox.TestBackend{InspectFunc: func(context.Context, string) (sandbox.Job, error) { return sandbox.Job{}, tc.inspectErr }}
			e, c, b := fixture(t, nil, backend)
			policy, err := (sandbox.LogPolicy{}).Normalize()
			if err != nil {
				t.Fatal(err)
			}
			req := request(b, "dispatch-gap", "run_command", CommandArgs{Command: []string{"fixture"}}, 1)
			tree, err := e.readTree(ctx, e.workspacePath(b.WorkspaceID))
			if err != nil {
				t.Fatal(err)
			}
			op := Operation{Request: req, BeforeHash: treeHash(tree), JobID: "fixture-container"}
			if _, _, err = e.journal.reserve(ctx, op, &policy); err != nil {
				t.Fatal(err)
			}
			if _, err = e.journal.db.Exec("UPDATE operations SET dispatch_started=1,docker_start_intent=?,cancel_requested=? WHERE id=?", tc.intent, tc.cancel, req.OperationID); err != nil {
				t.Fatal(err)
			}
			if err = e.Close(); err != nil {
				t.Fatal(err)
			}
			e, err = Open(c)
			if err != nil {
				t.Fatal(err)
			}
			defer e.Close()
			e.config.Backend = startIntentFixture{backend}
			inspect := InspectRequest{WorkspaceRequest: b, OperationID: req.OperationID}
			if tc.useCancel {
				op, err = e.CancelOperation(ctx, inspect)
			} else {
				op, err = e.InspectOperation(ctx, inspect)
			}
			if tc.inspectErr == nil && tc.status == Unknown && err != nil {
				op, err = e.journal.operation(ctx, req.OperationID)
			}
			if err != nil || op.Status != tc.status {
				t.Fatalf("unexpected disposition: %s %v %s", op.Status, err, op.Error)
			}
			w, err := e.journal.workspace(ctx, b.WorkspaceID)
			if err != nil {
				t.Fatal(err)
			}
			if tc.status == Unknown {
				if tc.inspectErr != nil && op.Error != tc.inspectErr.Error() {
					t.Fatalf("lost the backend evidence: want %q, got %q", tc.inspectErr, op.Error)
				}
				if w.ActiveOperation != req.OperationID || op.Receipt.SHA256 != "" {
					t.Fatal("ambiguous operation released")
				}
				return
			}
			if w.ActiveOperation != "" || op.Receipt.SHA256 == "" {
				t.Fatal("cancelled operation lacks durable receipt")
			}
			body, err := e.GetArtifact(ctx, ArtifactRequest{WorkspaceRequest: b, Ref: op.Receipt})
			if err != nil {
				t.Fatal(err)
			}
			defer body.Close()
			bytes, err := io.ReadAll(body)
			if err != nil {
				t.Fatal(err)
			}
			var saved Operation
			if err = json.Unmarshal(bytes, &saved); err != nil {
				t.Fatal(err)
			}
			for _, result := range []json.RawMessage{op.Result, saved.Result} {
				var proof struct {
					NeverStarted bool                `json:"never_started"`
					Absent       bool                `json:"container_absent"`
					Log          *sandbox.LogSummary `json:"log"`
				}
				if err = json.Unmarshal(result, &proof); err != nil || !proof.NeverStarted || !proof.Absent || proof.Log == nil || !proof.Log.Complete {
					t.Fatalf("missing strict receipt proof: %s %v", result, err)
				}
			}
			again, err := e.InspectOperation(ctx, inspect)
			if err != nil || again.Receipt != op.Receipt {
				t.Fatalf("replay lost receipt: %v", err)
			}
		})
	}
}

func TestTransferReceiptDoesNotChangeAfterSuccessorWork(t *testing.T) {
	ctx := context.Background()
	e, c, b := fixture(t, nil, nil)
	target := b
	target.Epoch++
	target = authorized(t, c.Signer, target)
	first, err := e.AdoptWorkspace(ctx, target)
	if err != nil {
		t.Fatal(err)
	}
	if _, err = e.StartOperation(ctx, patch(target, "successor", 1)); err != nil {
		t.Fatal(err)
	}
	if op := waitOperation(t, e, target, "successor", true); op.AfterRevision != 2 {
		t.Fatal(op.Status)
	}
	if err = e.Close(); err != nil {
		t.Fatal(err)
	}
	e, err = Open(c)
	if err != nil {
		t.Fatal(err)
	}
	defer e.Close()
	again, err := e.AdoptWorkspace(ctx, target)
	if err != nil || first != again {
		t.Fatalf("expected original transfer at revision %d, got %d: %v", first.Workspace.Revision, again.Workspace.Revision, err)
	}
	var prior uint64
	if err = e.journal.db.QueryRow("SELECT prior_epoch FROM workspace_transfers WHERE workspace=? AND epoch=?", b.WorkspaceID, target.Epoch).Scan(&prior); err != nil || prior != b.Epoch {
		t.Fatalf("transfer predecessor: %d %v", prior, err)
	}
}

func TestInspectionDistinguishesRetirementFromOpAbsence(t *testing.T) {
	ctx := context.Background()
	e, _, b := fixture(t, nil, nil)
	if _, err := e.StartOperation(ctx, patch(b, "settled", 1)); err != nil {
		t.Fatal(err)
	}
	op := waitOperation(t, e, b, "settled", true)
	inspect := func(id string) error {
		_, err := e.InspectOperation(ctx, InspectRequest{WorkspaceRequest: b, OperationID: domain.ID(id)})
		return err
	}
	if !errors.Is(inspect("absent"), domain.ErrNotFound) {
		t.Fatal("active absence lost")
	}
	if _, err := e.StopWorkspace(ctx, b); err != nil {
		t.Fatal(err)
	}
	if err := inspect("absent"); err == nil || err.Error() != "workspace_retired" {
		t.Fatalf("stopped absence: %v", err)
	}
	if _, err := e.ReleaseWorkspace(ctx, b); err != nil {
		t.Fatal(err)
	}
	if err := inspect("absent"); err == nil || err.Error() != "workspace_retired" {
		t.Fatalf("released absence: %v", err)
	}
	saved, err := e.InspectOperation(ctx, InspectRequest{WorkspaceRequest: b, OperationID: "settled"})
	if err != nil || saved.Receipt != op.Receipt {
		t.Fatal("retirement hid historical receipt", err)
	}
}

func TestMissingInspectionAndLateAdmissionShareTheWriterBoundary(t *testing.T) {
	for _, expiredGrant := range []bool{false, true} {
		t.Run(fmt.Sprintf("expired_grant_%t", expiredGrant), func(t *testing.T) {
			e, _, b := fixture(t, nil, nil)
			ctx := context.Background()
			entered := make(chan struct{})
			var calls, offset atomic.Int64
			initial := time.Now()
			e.config.Now = func() time.Time {
				if calls.Add(1) == 2 {
					close(entered)
				}
				return initial.Add(time.Duration(offset.Load()))
			}
			req := patch(b, "late-start", 1)
			req.Deadline = initial.Add(500 * time.Millisecond)
			unlock, err := e.lock(ctx, b.WorkspaceID)
			if err != nil {
				t.Fatal(err)
			}
			released := false
			defer func() {
				if !released {
					unlock()
				}
			}()
			late := make(chan error, 1)
			go func() { _, err := e.StartOperation(ctx, req); late <- err }()
			select {
			case <-entered:
			case <-time.After(3 * time.Second):
				t.Fatal("start did not reach pre-lock checks")
			}
			read, cancel := context.WithTimeout(ctx, 40*time.Millisecond)
			_, err = e.InspectOperation(read, InspectRequest{WorkspaceRequest: b, OperationID: req.OperationID})
			cancel()
			if !errors.Is(err, context.DeadlineExceeded) {
				t.Fatalf("missing-ID inspection passed a held writer lock: %v", err)
			}
			offset.Store(int64(time.Second))
			want := domain.ErrInvalid
			if expiredGrant {
				offset.Store(int64(2 * time.Hour))
				want = domain.ErrFenced
			}
			unlock()
			released = true
			if err = <-late; !errors.Is(err, want) {
				t.Fatalf("expired admission: %v", err)
			}
			if _, err = e.journal.operation(ctx, req.OperationID); !errors.Is(err, domain.ErrNotFound) {
				t.Fatalf("late request left a row: %v", err)
			}
			// The overdue writer did not reserve an ID or revise the checkout.
			w, err := e.journal.workspace(ctx, b.WorkspaceID)
			if err != nil || w.ActiveOperation != "" || w.Revision != 1 {
				t.Fatalf("late mutation: %+v %v", w, err)
			}
		})
	}
}

func TestTransferPublicationRecoversEveryPersistenceBoundary(t *testing.T) {
	for _, point := range []string{"after_transfer_fence", "before_transfer_artifact", "after_transfer_artifact", "before_transfer_commit", "after_transfer_commit"} {
		t.Run(point, func(t *testing.T) {
			ctx := context.Background()
			failure := errors.New("injected transfer interruption")
			e, c, b := fixture(t, func(where string) error {
				if where == point {
					return failure
				}
				return nil
			}, nil)
			b.Epoch = 2
			b = authorized(t, c.Signer, b)
			if _, err := e.AdoptWorkspace(ctx, b); !errors.Is(err, failure) {
				t.Fatalf("absent cut: %v", err)
			}
			var epoch, prior int
			var adopting, published bool
			if err := e.journal.db.QueryRow("SELECT w.epoch,w.adopting,t.prior_epoch,t.receipt IS NOT NULL FROM workspaces w JOIN workspace_transfers t ON w.id=t.workspace AND w.epoch=t.epoch").Scan(&epoch, &adopting, &prior, &published); err != nil {
				t.Fatal(err)
			}
			if epoch != 2 || prior != 1 || published != (point == "after_transfer_commit") || adopting == published {
				t.Fatalf("invalid transfer boundary %d %d %v %v", epoch, prior, adopting, published)
			}
			if err := e.Close(); err != nil {
				t.Fatal(err)
			}
			c.Fault = nil
			reopened, err := Open(c)
			if err != nil {
				t.Fatal(err)
			}
			defer reopened.Close()
			first, err := reopened.AdoptWorkspace(ctx, b)
			if err != nil || first.Workspace.Adopting || !first.NoActiveOperations {
				t.Fatalf("transfer repair: %+v %v", first, err)
			}
			replay, err := reopened.AdoptWorkspace(ctx, b)
			if err != nil || replay != first {
				t.Fatalf("duplicate transfer: %+v %v", replay, err)
			}
			var transitions, pins int
			if err = reopened.journal.db.QueryRow("SELECT (SELECT count(*) FROM workspace_transfers),(SELECT count(*) FROM runner_artifacts WHERE object_key=?)", first.Ref.ObjectKey).Scan(&transitions, &pins); err != nil || transitions != 1 || pins != 1 {
				t.Fatalf("transfer/pin count %d %d: %v", transitions, pins, err)
			}
		})
	}
}

func TestOverlappingAdoptsAndLateReceiptCannotCancelAnExecutingSuccessor(t *testing.T) {
	ctx := context.Background()
	fenced, release := make(chan struct{}), make(chan struct{})
	var firstFence atomic.Bool
	started, finish := make(chan struct{}), make(chan struct{})
	var cancellations, starts atomic.Int64
	backend := &sandbox.TestBackend{StartFunc: func(ctx context.Context, s sandbox.JobSpec) (sandbox.Job, error) {
		starts.Add(1)
		close(started)
		select {
		case <-finish:
		case <-ctx.Done():
			return sandbox.Job{}, ctx.Err()
		}
		return sandbox.Job{ID: s.ID, Started: true, ExitCode: 0}, nil
	}, CancelFunc: func(context.Context, string) (sandbox.Job, error) {
		cancellations.Add(1)
		return sandbox.Job{}, errors.New("unexpected cancellation")
	}}
	e, c, b := fixture(t, func(where string) error {
		if where == "after_transfer_fence" && !firstFence.Swap(true) {
			close(fenced)
			<-release
		}
		return nil
	}, backend)
	b.Epoch = 2
	b = authorized(t, c.Signer, b)
	type result struct {
		receipt StopReceipt
		err     error
	}
	call := func() <-chan result {
		ch := make(chan result, 1)
		go func() { r, err := e.AdoptWorkspace(ctx, b); ch <- result{r, err} }()
		return ch
	}
	pending := call()
	select {
	case <-fenced:
	case <-time.After(time.Second):
		t.Fatal("first adopt did not reach fence")
	}
	concurrent := call()
	select {
	case <-concurrent:
		t.Fatal("duplicate entered incomplete transfer")
	case <-time.After(30 * time.Millisecond):
	}
	close(release)
	a, both := <-pending, <-concurrent
	if a.err != nil || both.err != nil || a.receipt != both.receipt {
		t.Fatal("overlapping receipts disagree")
	}
	op := request(b, "held-successor", "run_command", CommandArgs{Command: []string{"true"}}, 1)
	if _, err := e.StartOperation(ctx, op); err != nil {
		t.Fatal(err)
	}
	select {
	case <-started:
	case <-time.After(2 * time.Second):
		t.Fatal("successor did not start")
	}
	defer func() {
		select {
		case <-finish:
		default:
			close(finish)
		}
	}()
	late := call()
	select {
	case duplicate := <-late:
		if duplicate.err != nil || duplicate.receipt != a.receipt {
			t.Fatalf("late receipt: %+v", duplicate)
		}
	case <-time.After(500 * time.Millisecond):
		t.Fatal("duplicate waited for successor writer")
	}
	current, err := e.journal.operation(ctx, op.OperationID)
	if err != nil || current.CancelRequested || current.Status.Terminal() {
		t.Fatalf("changed successor: %+v %v", current, err)
	}
	close(finish)
	saved := waitOperation(t, e, b, op.OperationID, true)
	if saved.Status != Succeeded || cancellations.Load() != 0 || starts.Load() != 1 {
		t.Fatalf("successor status %v starts/cancels %d/%d", saved.Status, starts.Load(), cancellations.Load())
	}
}
