package runnerclient

import (
	"context"
	"errors"
	"strings"
	"testing"
	"time"

	"holdfast/runner/internal/domain"
	"holdfast/runner/internal/runner"
)

// An inspect grant reaches only refs that an operation in its own workspace
// published. A ref from another workspace in the same run, a ref whose identity
// was altered, and a relabelled ref are all refused without bytes.
func TestGetArtifactRefusesRefsOutsideGrantWorkspace(t *testing.T) {
	e, r := engineFixture(t)
	socket := shortDir(t) + "/runner.sock"
	server, err := Serve(ServerConfig{UnixSocket: socket}, e)
	if err != nil {
		t.Fatal(err)
	}
	defer closeServer(t, server)
	client, err := Dial(context.Background(), ClientConfig{UnixSocket: socket})
	if err != nil {
		t.Fatal(err)
	}
	defer client.Close()
	signer, err := runner.NewSigner([]byte(strings.Repeat("x", 32)))
	if err != nil {
		t.Fatal(err)
	}
	now := time.Now()
	otherGrant, err := signer.Sign(runner.Claims{TenantID: r.TenantID, RunID: r.RunID, WorkspaceID: "other", Epoch: 1, IssuedAt: now, ExpiresAt: now.Add(time.Minute), Permissions: []string{"prepare", "execute", "inspect"}}, now.Add(2*time.Minute))
	if err != nil {
		t.Fatal(err)
	}
	other := runner.WorkspaceRequest{TenantID: r.TenantID, RunID: r.RunID, WorkspaceID: "other", Epoch: 1, Grant: otherGrant}
	receipt := func(w runner.WorkspaceRequest, id domain.ID) runner.Operation {
		t.Helper()
		if _, err := client.PrepareWorkspace(context.Background(), runner.PrepareRequest{WorkspaceRequest: w, SourceID: "source", ProfileID: "python"}); err != nil {
			t.Fatal(err)
		}
		if _, err := client.StartOperation(context.Background(), operationRequest(w, id)); err != nil {
			t.Fatal(err)
		}
		deadline := time.Now().Add(5 * time.Second)
		for {
			op, err := client.InspectOperation(context.Background(), runner.InspectRequest{WorkspaceRequest: w, OperationID: id})
			if err != nil {
				t.Fatal(err)
			}
			if op.Status.Terminal() {
				if op.Status != runner.Succeeded || op.Receipt.SHA256 == "" {
					t.Fatalf("receipt was not published: %+v", op)
				}
				return op
			}
			if time.Now().After(deadline) {
				t.Fatalf("operation did not finish: %s", op.Status)
			}
			time.Sleep(time.Millisecond)
		}
	}
	mine := receipt(r, "mine-op")
	theirs := receipt(other, "their-op")
	if _, err := readArtifact(client, runner.ArtifactRequest{WorkspaceRequest: other, Ref: theirs.Receipt}); err != nil {
		t.Fatalf("own workspace grant could not read its receipt: %v", err)
	}
	if _, err := readArtifact(client, runner.ArtifactRequest{WorkspaceRequest: r, Ref: mine.Receipt}); err != nil {
		t.Fatalf("own workspace grant could not read its receipt: %v", err)
	}

	cross, err := readArtifact(client, runner.ArtifactRequest{WorkspaceRequest: r, Ref: theirs.Receipt})
	if err == nil || len(cross) != 0 {
		t.Fatalf("grant for workspace %q read a receipt of workspace %q: err=%v bytes=%d", r.WorkspaceID, other.WorkspaceID, err, len(cross))
	}

	relabelled := mine.Receipt
	relabelled.Kind = "operation_log"
	if got, err := readArtifact(client, runner.ArtifactRequest{WorkspaceRequest: r, Ref: relabelled}); err == nil || len(got) != 0 {
		t.Fatalf("relabelled receipt was served as a log: err=%v bytes=%d", err, len(got))
	}
	forged := mine.Receipt
	forged.SHA256 = theirs.Receipt.SHA256
	if got, err := readArtifact(client, runner.ArtifactRequest{WorkspaceRequest: r, Ref: forged}); err == nil || len(got) != 0 {
		t.Fatalf("ref with a foreign sha256 was served: err=%v bytes=%d", err, len(got))
	}
	foreignKey := mine.Receipt
	foreignKey.ObjectKey, foreignKey.SHA256, foreignKey.Size = theirs.Receipt.ObjectKey, theirs.Receipt.SHA256, theirs.Receipt.Size
	if got, err := readArtifact(client, runner.ArtifactRequest{WorkspaceRequest: r, Ref: foreignKey}); err == nil || len(got) != 0 {
		t.Fatalf("foreign object key was served: err=%v bytes=%d", err, len(got))
	}
	snapshot := mine.Receipt
	snapshot.Kind = "workspace_snapshot"
	if _, err := readArtifact(client, runner.ArtifactRequest{WorkspaceRequest: r, Ref: snapshot}); !errors.Is(err, domain.ErrInvalid) {
		t.Fatalf("non receipt/log kind was not rejected as invalid: %v", err)
	}
}
