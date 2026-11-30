package runner

import (
	"context"
	"encoding/json"
	"errors"
	"os"
	"strings"
	"testing"
	"time"

	"holdfast/runner/internal/domain"
)

func observationTicket(t *testing.T, e *Engine, b WorkspaceRequest, id domain.ID, journal string) WorkspaceRequest {
	t.Helper()
	now := time.Now()
	claims := Claims{Purpose: "evidence", OperationID: id, JournalID: journal, TenantID: b.TenantID, RunID: b.RunID,
		WorkspaceID: b.WorkspaceID, Epoch: b.Epoch, IssuedAt: now, ExpiresAt: now.Add(time.Minute), Permissions: []string{"observe_operation"}}
	if _, err := e.config.Signer.Sign(claims, now.Add(2*time.Minute)); !errors.Is(err, domain.ErrForbidden) {
		t.Fatalf("ordinary lease signer minted investigation grant: %v", err)
	}
	// The scoped supervisor, exercised separately over gRPC, mints this purpose.
	wire, err := e.config.Signer.sign(claims, now.Add(2*time.Minute))
	if err != nil {
		t.Fatal(err)
	}
	b.Grant = wire
	return b
}

func TestInvestigationOnlyReadsBoundDurableFacts(t *testing.T) {
	ctx := context.Background()
	e, _, b := fixture(t, nil, nil)
	var journal string
	if err := e.journal.db.QueryRow("SELECT id FROM journal_identity WHERE singleton=1").Scan(&journal); err != nil {
		t.Fatal(err)
	}
	if _, err := e.StartOperation(ctx, patch(b, "done", 1)); err != nil {
		t.Fatal(err)
	}
	settled := waitOperation(t, e, b, "done", true)
	ticket := observationTicket(t, e, b, "done", journal)
	inspect := func(binding WorkspaceRequest, id domain.ID) (Operation, error) {
		return e.InspectOperation(ctx, InspectRequest{WorkspaceRequest: binding, OperationID: id})
	}
	out, err := inspect(ticket, "done")
	if err != nil || out.Receipt != settled.Receipt {
		t.Fatalf("terminal observation: %+v %v", out, err)
	}
	if _, err = inspect(ticket, "foreign"); !errors.Is(err, domain.ErrForbidden) {
		t.Fatalf("wrong ID: %v", err)
	}
	for _, permission := range []string{"inspect", "execute", "cancel", "release", "adopt", "observe_operation"} {
		if err = e.config.Signer.Verify(ticket.Grant, ticket, permission, time.Now()); !errors.Is(err, domain.ErrForbidden) {
			t.Fatalf("ordinary %s accepted: %v", permission, err)
		}
	}
	if _, err = inspect(observationTicket(t, e, b, "done", strings.Repeat("0", 64)), "done"); !errors.Is(err, domain.ErrFenced) {
		t.Fatalf("wrong journal: %v", err)
	}
	absent := observationTicket(t, e, b, "missing", journal)
	if _, err = inspect(absent, "missing"); !errors.Is(err, domain.ErrReconciliation) {
		t.Fatalf("active workspace certified absence: %v", err)
	}
	// A partially admitted file operation is deliberately recoverable by the
	// ordinary inspector. Evidence reads must leave its journal entry untouched.
	req := patch(b, "pending", 2)
	tree, err := e.readTree(ctx, e.workspacePath(b.WorkspaceID))
	if err != nil {
		t.Fatal(err)
	}
	if _, _, err = e.journal.reserve(ctx, Operation{Request: req, BeforeHash: treeHash(tree)}, nil); err != nil {
		t.Fatal(err)
	}
	pending := observationTicket(t, e, b, "pending", journal)
	if _, err = inspect(pending, "pending"); !errors.Is(err, domain.ErrReconciliation) {
		t.Fatalf("changed unsettled operation: %v", err)
	}
	stored, err := e.journal.operation(ctx, "pending")
	if err != nil || stored.Status != Prepared || stored.Receipt.SHA256 != "" {
		t.Fatalf("evidence read settled work: %+v %v", stored, err)
	}
}

func TestInvestigationRequiresMatchingEpochForRetiredAbsence(t *testing.T) {
	e, _, b := fixture(t, nil, nil)
	var journal string
	if err := e.journal.db.QueryRow("SELECT id FROM journal_identity").Scan(&journal); err != nil {
		t.Fatal(err)
	}
	if _, err := e.StopWorkspace(context.Background(), b); err != nil {
		t.Fatal(err)
	}
	for _, epoch := range []uint64{1, 2} {
		next := b
		next.Epoch = epoch
		next = observationTicket(t, e, next, "absent", journal)
		_, err := e.InspectOperation(context.Background(), InspectRequest{WorkspaceRequest: next, OperationID: "absent"})
		want := domain.ErrFenced
		if epoch == b.Epoch {
			want = domain.ErrWorkspaceRetired
		}
		if !errors.Is(err, want) {
			t.Fatalf("epoch %d: %v", epoch, err)
		}
	}
}

func TestScopedSupervisorGrantVectors(t *testing.T) {
	contents, err := os.ReadFile("../../../packages/executor/testdata/scoped-grants.json")
	if err != nil {
		t.Fatal(err)
	}
	var rows []struct {
		Claims Claims
		Token  string
	}
	if err = json.Unmarshal(contents, &rows); err != nil || len(rows) != 2 {
		t.Fatalf("fixture: %v", err)
	}
	key := make([]byte, 32)
	for i := range key {
		key[i] = byte(i)
	}
	signer, err := NewSigner(key)
	if err != nil {
		t.Fatal(err)
	}
	for _, row := range rows {
		c := row.Claims
		limit := c.ExpiresAt.Add(time.Minute)
		token, err := signer.sign(c, limit)
		if err != nil || token != row.Token {
			t.Fatalf("%s changed wire encoding: %v", c.Purpose, err)
		}
		b := WorkspaceRequest{TenantID: c.TenantID, RunID: c.RunID, WorkspaceID: c.WorkspaceID, Epoch: c.Epoch, Grant: token}
		if _, err = signer.authenticated(token, b, c.IssuedAt); err != nil {
			t.Fatal(err)
		}
		if err = signer.Verify(token, b, c.Permissions[0], c.IssuedAt); !errors.Is(err, domain.ErrForbidden) {
			t.Fatalf("%s accepted by normal verifier: %v", c.Purpose, err)
		}
		if _, err = signer.authenticated(token, b, c.ExpiresAt); !errors.Is(err, domain.ErrFenced) {
			t.Fatal("expired ticket authenticated")
		}
		if c.Purpose == "legacy_successor" {
			c.TransferID = "opaque-id"
			if _, err = signer.sign(c, limit); !errors.Is(err, domain.ErrForbidden) {
				t.Fatal("accepted malformed assignment UUID")
			}
		}
	}
}
