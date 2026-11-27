package runnerclient

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"io"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"holdfast/runner/internal/artifact"
	"holdfast/runner/internal/domain"
	"holdfast/runner/internal/runner"
	"holdfast/runner/internal/sandbox"
)

func TestGetArtifactStreamsReceiptWithinGrant(t *testing.T) {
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
	if _, err := client.PrepareWorkspace(context.Background(), runner.PrepareRequest{WorkspaceRequest: r, SourceID: "source", ProfileID: "python"}); err != nil {
		t.Fatal(err)
	}
	if _, err := client.StartOperation(context.Background(), operationRequest(r, "receipt-op")); err != nil {
		t.Fatal(err)
	}
	var op runner.Operation
	deadline := time.Now().Add(5 * time.Second)
	for {
		op, err = client.InspectOperation(context.Background(), runner.InspectRequest{WorkspaceRequest: r, OperationID: "receipt-op"})
		if err != nil {
			t.Fatal(err)
		}
		if op.Status.Terminal() {
			break
		}
		if time.Now().After(deadline) {
			t.Fatalf("operation did not finish: %s", op.Status)
		}
		time.Sleep(time.Millisecond)
	}
	if op.Status != runner.Succeeded || op.Receipt.SHA256 == "" || op.Receipt.Kind != "operation_receipt" {
		t.Fatalf("receipt was not published: %+v", op)
	}

	data, err := readArtifact(client, runner.ArtifactRequest{WorkspaceRequest: r, Ref: op.Receipt})
	if err != nil {
		t.Fatalf("inspect grant could not stream the receipt: %v", err)
	}
	sum := sha256.Sum256(data)
	if hex.EncodeToString(sum[:]) != op.Receipt.SHA256 || int64(len(data)) != op.Receipt.Size {
		t.Fatalf("streamed bytes are not the receipt object: got %d bytes hash %s ref %+v", len(data), hex.EncodeToString(sum[:]), op.Receipt)
	}
	var streamed runner.Operation
	if json.Unmarshal(data, &streamed) != nil || streamed.Request.OperationID != "receipt-op" || streamed.Request.Grant != "" {
		t.Fatalf("stream is not the operation receipt: %s", data)
	}
	again, err := readArtifact(client, runner.ArtifactRequest{WorkspaceRequest: r, Ref: op.Receipt})
	if err != nil || string(again) != string(data) {
		t.Fatalf("repeat read changed the receipt: %v", err)
	}

	signer, err := runner.NewSigner([]byte(strings.Repeat("x", 32)))
	if err != nil {
		t.Fatal(err)
	}
	now := time.Now()
	token, err := signer.Sign(runner.Claims{TenantID: r.TenantID, RunID: r.RunID, WorkspaceID: r.WorkspaceID, Epoch: r.Epoch, IssuedAt: now, ExpiresAt: now.Add(time.Minute), Permissions: []string{"execute", "prepare"}}, now.Add(2*time.Minute))
	if err != nil {
		t.Fatal(err)
	}
	denied := r
	denied.Grant = token
	leaked, err := readArtifact(client, runner.ArtifactRequest{WorkspaceRequest: denied, Ref: op.Receipt})
	if !errors.Is(err, domain.ErrForbidden) || len(leaked) != 0 {
		t.Fatalf("grant without inspect was not rejected: %v bytes=%d", err, len(leaked))
	}
}

func TestGetArtifactStreamsOperationLogWithinGrant(t *testing.T) {
	e, r := logEngineFixture(t)
	socket := filepath.Join(shortDir(t), "runner.sock")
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
	if _, err := client.PrepareWorkspace(context.Background(), runner.PrepareRequest{WorkspaceRequest: r, SourceID: "source", ProfileID: "python"}); err != nil {
		t.Fatal(err)
	}
	args := json.RawMessage(`{"command":["fixture"]}`)
	digest := sha256.Sum256(args)
	if _, err := client.StartOperation(context.Background(), runner.OperationRequest{WorkspaceRequest: r, OperationID: "log-op", ExpectedRevision: 1, Kind: "run_command", Args: args, ArgsHash: hex.EncodeToString(digest[:]), PolicyVersion: "policy-1", Deadline: time.Now().Add(time.Minute).UTC()}); err != nil {
		t.Fatal(err)
	}
	var op runner.Operation
	deadline := time.Now().Add(5 * time.Second)
	for {
		op, err = client.InspectOperation(context.Background(), runner.InspectRequest{WorkspaceRequest: r, OperationID: "log-op"})
		if err != nil {
			t.Fatal(err)
		}
		if op.Status.Terminal() {
			break
		}
		if time.Now().After(deadline) {
			t.Fatalf("operation did not finish: %s %s", op.Status, op.Error)
		}
		time.Sleep(time.Millisecond)
	}
	var job sandbox.Job
	if op.Status != runner.Succeeded || json.Unmarshal(op.Result, &job) != nil || job.Log == nil || job.Log.Artifact.Kind != "operation_log" || job.Log.Artifact.SHA256 == "" {
		t.Fatalf("operation log was not published: status=%s err=%s result=%s", op.Status, op.Error, op.Result)
	}
	if job.Log.Artifact.SHA256 == op.Receipt.SHA256 {
		t.Fatal("log ref is the receipt, not a separate operation_log")
	}
	data, err := readArtifact(client, runner.ArtifactRequest{WorkspaceRequest: r, Ref: job.Log.Artifact})
	if err != nil {
		t.Fatalf("inspect grant could not stream the log: %v", err)
	}
	sum := sha256.Sum256(data)
	if hex.EncodeToString(sum[:]) != job.Log.Artifact.SHA256 || int64(len(data)) != job.Log.Artifact.Size || len(data) == 0 {
		t.Fatalf("streamed bytes are not the log object: got %d bytes hash %s ref %+v", len(data), hex.EncodeToString(sum[:]), job.Log.Artifact)
	}
	signer, err := runner.NewSigner([]byte(strings.Repeat("x", 32)))
	if err != nil {
		t.Fatal(err)
	}
	now := time.Now()
	token, err := signer.Sign(runner.Claims{TenantID: r.TenantID, RunID: r.RunID, WorkspaceID: r.WorkspaceID, Epoch: r.Epoch, IssuedAt: now, ExpiresAt: now.Add(time.Minute), Permissions: []string{"execute", "prepare"}}, now.Add(2*time.Minute))
	if err != nil {
		t.Fatal(err)
	}
	denied := r
	denied.Grant = token
	leaked, err := readArtifact(client, runner.ArtifactRequest{WorkspaceRequest: denied, Ref: job.Log.Artifact})
	if !errors.Is(err, domain.ErrForbidden) || len(leaked) != 0 {
		t.Fatalf("grant without inspect was not rejected for the log: %v bytes=%d", err, len(leaked))
	}
}

func logEngineFixture(t *testing.T) (*runner.Engine, runner.WorkspaceRequest) {
	t.Helper()
	root := shortDir(t)
	source := filepath.Join(root, "source")
	if err := os.Mkdir(source, 0700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(source, "main.py"), []byte("bug\n"), 0600); err != nil {
		t.Fatal(err)
	}
	store, err := artifact.NewLocalStore(filepath.Join(root, "artifacts"), 8<<20)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = store.Close() })
	policy, err := (sandbox.LogPolicy{}).Normalize()
	if err != nil {
		t.Fatal(err)
	}
	signer, err := runner.NewSigner([]byte(strings.Repeat("x", 32)))
	if err != nil {
		t.Fatal(err)
	}
	backend := &sandbox.TestBackend{StartFunc: func(_ context.Context, spec sandbox.JobSpec) (sandbox.Job, error) {
		if spec.Capture == nil {
			return sandbox.Job{}, errors.New("run_command did not attach a log capture")
		}
		if err := spec.Capture.Write(1, []byte("log-bytes")); err != nil {
			return sandbox.Job{}, err
		}
		if err := spec.Capture.Finish(true, "", false, false); err != nil {
			return sandbox.Job{}, err
		}
		summary, preview := spec.Capture.Snapshot()
		return sandbox.Job{ID: spec.ID, Started: true, Output: preview, Log: &summary}, nil
	}}
	e, err := runner.Open(runner.Config{RootDir: filepath.Join(root, "runner"), JournalPath: filepath.Join(root, "journal.db"), Artifacts: store, Backend: backend, Signer: signer, Logs: &policy, Sources: map[string]string{"source": source}, Profiles: map[string]sandbox.Profile{"python": {ID: "python"}}})
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = e.Close() })
	now := time.Now()
	grant, err := signer.Sign(runner.Claims{TenantID: "tenant", RunID: "run", WorkspaceID: "workspace", Epoch: 1, IssuedAt: now, ExpiresAt: now.Add(time.Minute), Permissions: []string{"prepare", "execute", "inspect", "cancel", "adopt", "snapshot", "release"}}, now.Add(2*time.Minute))
	if err != nil {
		t.Fatal(err)
	}
	return e, runner.WorkspaceRequest{TenantID: "tenant", RunID: "run", WorkspaceID: "workspace", Epoch: 1, Grant: grant}
}

func readArtifact(c *Client, r runner.ArtifactRequest) ([]byte, error) {
	body, err := c.GetArtifact(context.Background(), r)
	if err != nil {
		return nil, err
	}
	defer body.Close()
	return io.ReadAll(body)
}
