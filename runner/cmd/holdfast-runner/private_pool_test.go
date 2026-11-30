package main

import (
	"context"
	"encoding/json"
	"os"
	"os/signal"
	"path/filepath"
	"syscall"
	"testing"
	"time"

	"holdfast/runner/internal/artifact"
	"holdfast/runner/internal/domain"
	"holdfast/runner/internal/runner"
	"holdfast/runner/internal/runnerclient"
	"holdfast/runner/internal/sandbox"
)

// The campaign integration test owns two temporary directories. This test-only
// binary exercises the ordinary volume allocator, import journal, artifacts and
// authenticated Unix RPC service without requiring two additional ext4 mounts.
func TestDisposableCampaignPool(t *testing.T) {
	root := os.Getenv("HOLDFAST_TEST_POOL_ROOT")
	if root == "" {
		t.Skip("private controller integration fixture")
	}
	if !filepath.IsAbs(root) {
		t.Fatal("absolute test directory required")
	}
	key, err := os.ReadFile(filepath.Join(root, "test-key"))
	if err != nil {
		t.Fatal(err)
	}
	signer, err := runner.NewSigner(key)
	if err != nil {
		t.Fatal(err)
	}
	ctx, cancel := context.WithTimeout(context.Background(), 15*time.Second)
	defer cancel()
	socket := filepath.Join(root, "rpc")
	if data := os.Getenv("HOLDFAST_TEST_POOL_REQUEST"); data != "" {
		var command struct{ Mode, Workspace, Tenant, Run string }
		if err = json.Unmarshal([]byte(data), &command); err != nil {
			t.Fatal(err)
		}
		rpc, err := runnerclient.Dial(ctx, runnerclient.ClientConfig{UnixSocket: socket})
		if err != nil {
			t.Fatal(err)
		}
		defer rpc.Close()
		b := runner.WorkspaceRequest{TenantID: domain.ID(command.Tenant), RunID: domain.ID(command.Run), WorkspaceID: domain.ID(command.Workspace), Epoch: 1}
		now := time.Now()
		b.Grant, err = signer.Sign(runner.Claims{TenantID: b.TenantID, RunID: b.RunID, WorkspaceID: b.WorkspaceID, Epoch: b.Epoch,
			Permissions: []string{"prepare", "cancel", "snapshot", "release"}, IssuedAt: now, ExpiresAt: now.Add(time.Minute)}, now.Add(2*time.Minute))
		if err != nil {
			t.Fatal(err)
		}
		switch command.Mode {
		case "prepare":
			_, err = rpc.PrepareWorkspace(ctx, runner.PrepareRequest{WorkspaceRequest: b, ProfileID: "profile", SourceID: "source"})
		case "release":
			if _, err = rpc.StopWorkspace(ctx, b); err == nil {
				if _, err = rpc.SealSnapshot(ctx, b); err == nil {
					_, err = rpc.ReleaseWorkspace(ctx, b)
				}
			}
		default:
			t.Fatal("unrecognized private pool operation")
		}
		if err != nil {
			t.Fatal(err)
		}
		return
	}
	store, err := artifact.NewLocalStore(filepath.Join(root, "blobs"), 32<<20)
	if err != nil {
		t.Fatal(err)
	}
	defer store.Close()
	slots := []sandbox.VolumeSpec{{ID: "left", MountPath: filepath.Join(root, "left")}, {ID: "right", MountPath: filepath.Join(root, "right")}}
	originals := map[string]os.FileInfo{}
	for _, slot := range slots {
		info, err := os.Stat(slot.MountPath)
		if err != nil || !info.IsDir() {
			t.Fatalf("missing directory slot %s", slot.ID)
		}
		originals[slot.ID] = info
	}
	verify := func(_ context.Context, slot sandbox.VolumeSpec) error {
		now, err := os.Stat(slot.MountPath)
		if err != nil {
			return err
		}
		if !os.SameFile(originals[slot.ID], now) {
			return domain.ErrFenced
		}
		return nil
	}
	e, err := runner.Open(runner.Config{RootDir: filepath.Join(root, "runner"), JournalPath: filepath.Join(root, "journal"),
		Artifacts: store, Signer: signer, Backend: &sandbox.TestBackend{}, Sources: map[string]string{"source": filepath.Join(root, "source")},
		Profiles: map[string]sandbox.Profile{"profile": {ID: "profile"}}, VolumeSlots: slots, TestVolumeVerifier: verify,
		OperatorFault: func(point string, req runner.OperationRequest) error {
			if point == "after_import_before_workspace" {
				// The assignment integration kills both peers while the imported
				// directory and its lease exist but the workspace row does not.
				path := filepath.Join(root, "hold-import")
				if marker, err := os.ReadFile(path); err == nil && string(marker) == string(req.WorkspaceID) {
					if err = os.WriteFile(filepath.Join(root, "inside-import"), marker, 0600); err != nil {
						return err
					}
					for {
						if _, err := os.Stat(path); os.IsNotExist(err) {
							break
						} else if err != nil {
							return err
						}
						time.Sleep(10 * time.Millisecond)
					}
				}
				if marker, err := os.ReadFile(filepath.Join(root, "interrupt-import")); err == nil && string(marker) == string(req.WorkspaceID) {
					return domain.ErrReconciliation
				}
			}
			return nil
		}})
	if err != nil {
		t.Fatal(err)
	}
	defer e.Close()
	server, err := runnerclient.Serve(runnerclient.ServerConfig{UnixSocket: socket}, e)
	if err != nil {
		t.Fatal(err)
	}
	stop, end := signal.NotifyContext(context.Background(), syscall.SIGTERM)
	defer end()
	<-stop.Done()
	closeCtx, closeCancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer closeCancel()
	if err = server.Close(closeCtx); err != nil {
		t.Fatal(err)
	}
}
