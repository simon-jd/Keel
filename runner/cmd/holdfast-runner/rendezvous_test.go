package main

import (
	"errors"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"holdfast/runner/internal/runner"
)

func TestScopedDockerStartWaitsForWorkloadAck(t *testing.T) {
	const env = "HOLDFAST_RENDEZVOUS_TEST_PLAN"
	container := strings.Repeat("b", 64)
	if path := os.Getenv(env); path != "" {
		c, err := loadFaultController(path, filepath.Dir(filepath.Dir(path)))
		if err != nil {
			t.Fatal(err)
		}
		p := c.plan
		r := runner.OperationRequest{WorkspaceRequest: runner.WorkspaceRequest{TenantID: p.TenantID, RunID: p.RunID, WorkspaceID: p.WorkspaceID, Epoch: p.Epoch}, OperationID: p.OperationID}
		if err := os.WriteFile(path+".entered", []byte("running"), 0600); err != nil {
			t.Fatal(err)
		}
		if err := c.hitContainer("after_docker_start", r, container); err != nil {
			os.Exit(20)
		}
		t.Fatal("fault hook returned")
	}
	for _, mode := range []string{"matching", "foreign", "expired"} {
		t.Run(mode, func(t *testing.T) {
			_, file, p := planFixture(t)
			p.Point, p.Action, p.DelayMillis, p.Rendezvous = "after_docker_start", "exit", 0, strings.Repeat("a", 64)
			p.ExpiresAt = time.Now().Add(3 * time.Second)
			if mode == "expired" {
				p.ExpiresAt = time.Now().Add(500 * time.Millisecond)
			}
			writePlan(t, file, p)
			child := exec.Command(os.Args[0], "-test.run=^TestScopedDockerStartWaitsForWorkloadAck$")
			child.Env = append(os.Environ(), env+"="+file)
			if err := child.Start(); err != nil {
				t.Fatal(err)
			}
			t.Cleanup(func() {
				if child.ProcessState == nil {
					child.Process.Kill()
					child.Wait()
				}
			})
			until := time.Now().Add(2 * time.Second)
			for {
				if _, err := os.Stat(file + ".entered"); err == nil {
					break
				}
				if time.Now().After(until) {
					t.Fatal("child did not enter")
				}
				time.Sleep(5 * time.Millisecond)
			}
			time.Sleep(60 * time.Millisecond)
			if _, err := os.Stat(file + ".used"); !errors.Is(err, os.ErrNotExist) {
				t.Fatal("docker running alone triggered exit")
			}
			want := 20
			if mode != "expired" {
				id := container
				if mode == "foreign" {
					id = strings.Repeat("c", 64)
				} else {
					want = 86
				}
				ack := "{\"nonce\":\"" + p.Rendezvous + "\",\"operation_id\":\"operation\",\"container_id\":\"" + id + "\"}"
				if err := os.WriteFile(file+".tmp", []byte(ack), 0600); err != nil {
					t.Fatal(err)
				}
				if err := os.Rename(file+".tmp", file+".ready"); err != nil {
					t.Fatal(err)
				}
			}
			err := child.Wait()
			var exit *exec.ExitError
			if !errors.As(err, &exit) || exit.ExitCode() != want {
				t.Fatalf("child %v, want %d", err, want)
			}
			_, err = os.Stat(file + ".used")
			if mode == "matching" && err != nil || mode != "matching" && !errors.Is(err, os.ErrNotExist) {
				t.Fatalf("fault marker: %v", err)
			}
		})
	}
}
