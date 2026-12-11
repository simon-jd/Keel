package sandbox

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"testing"
	"time"

	"holdfast/runner/internal/domain"
)

func TestDockerFailsClosedWithoutActualRootlessCgroupCapabilities(t *testing.T) {
	for _, raw := range []string{
		`{"SecurityOptions":["name=apparmor","name=seccomp"],"CgroupVersion":"2","MemoryLimit":true,"PidsLimit":true,"CpuCfsQuota":true,"CpuCfsPeriod":true}`,
		`{"SecurityOptions":["name=rootless"],"CgroupVersion":"1","MemoryLimit":true,"PidsLimit":true,"CpuCfsQuota":true,"CpuCfsPeriod":true}`,
		`{"SecurityOptions":["name=rootless"],"CgroupVersion":"2","MemoryLimit":false,"PidsLimit":true,"CpuCfsQuota":true,"CpuCfsPeriod":true}`,
		`{broken`,
	} {
		if err := checkDaemonInfo([]byte(raw)); !errors.Is(err, ErrUnavailable) {
			t.Fatalf("unsafe daemon accepted: %s: %v", raw, err)
		}
	}
	if err := checkDaemonInfo([]byte(`{"SecurityOptions":["name=rootless"],"CgroupVersion":"2","MemoryLimit":true,"PidsLimit":true,"CpuCfsQuota":true,"CpuCfsPeriod":true}`)); err != nil {
		t.Fatal(err)
	}
}
func TestBoundedLogWriterDrainsWithoutGrowing(t *testing.T) {
	b := &boundedBuffer{max: 128}
	input := bytes.Repeat([]byte("x"), 1<<20)
	for range 10 {
		n, err := b.Write(input)
		if err != nil || n != len(input) {
			t.Fatal("writer failed to drain")
		}
	}
	if b.Len() != 128 {
		t.Fatal("log buffer grew beyond limit")
	}
}

// This records the real Docker adapter's CLI admission arguments; it creates
// no container and makes no kernel-isolation claim.
func TestDockerTmpfsExecutionIsExplicitAndKeepsFixedBounds(t *testing.T) {
	for _, executable := range []bool{false, true} {
		t.Run(fmt.Sprint(executable), func(t *testing.T) {
			dir := t.TempDir()
			t.Setenv("FORGE_DOCKER_STUB_DIR", dir)
			binary := filepath.Join(dir, "docker-stub")
			script := `#!/bin/sh
set -eu
case "$1" in
 info) printf '%s' '{"SecurityOptions":["name=rootless"],"CgroupVersion":"2","MemoryLimit":true,"PidsLimit":true,"CpuCfsQuota":true,"CpuCfsPeriod":true}' ;;
 container)
  if test -f "$FORGE_DOCKER_STUB_DIR/created"; then
   printf '%s' '[{"Config":{"Labels":{"forge.runtime":"1"}},"State":{"Running":true,"ExitCode":0,"StartedAt":"2026-09-08T00:00:00Z","Error":""}}]'
  else echo 'No such container' >&2;exit 1;fi ;;
 create) printf '%s\n' "$@" >"$FORGE_DOCKER_STUB_DIR/argv"; : >"$FORGE_DOCKER_STUB_DIR/created" ;;
 start) test -f "$FORGE_DOCKER_STUB_DIR/start-intent" ;;
 *) exit 2 ;;
esac
`
			if err := os.WriteFile(binary, []byte(script), 0700); err != nil {
				t.Fatal(err)
			}
			d := Docker{Binary: binary, WorkspaceQuota: recordingQuota{}}
			_, err := d.Start(context.Background(), JobSpec{ID: "fixture", Workspace: dir, Profile: Profile{ID: "fixture", Image: "fixture@sha256:" + strings.Repeat("a", 64), MemoryBytes: 256 << 20, WorkspaceQuotaBytes: 256 << 20, CPUs: 1, PIDs: 64, User: "1000:1000", TmpfsExecutable: executable}, Command: []string{"fixture"}, Deadline: time.Now().Add(time.Minute), TrustedVerification: true, BeforeStart: func(context.Context) error {
				return os.WriteFile(filepath.Join(dir, "start-intent"), []byte("committed"), 0600)
			}})
			if err != nil {
				t.Fatal(err)
			}
			raw, err := os.ReadFile(filepath.Join(dir, "argv"))
			if err != nil {
				t.Fatal(err)
			}
			args := strings.Split(strings.TrimSpace(string(raw)), "\n")
			tmpfsCount := 0
			mountCount := 0
			for i, arg := range args {
				if arg == "--tmpfs" {
					tmpfsCount++
					want := "/tmp:rw,nosuid,nodev,noexec,size=67108864"
					if executable {
						want = "/tmp:rw,nosuid,nodev,exec,size=67108864"
					}
					if i+1 >= len(args) || args[i+1] != want {
						t.Fatalf("unbounded or unexpected scratch mount: %s", raw)
					}
				}
				if arg == "--mount" {
					mountCount++
					if i+1 >= len(args) || args[i+1] != "type=bind,src="+dir+",dst=/workspace,readonly" {
						t.Fatalf("verification checkout became writable: %s", raw)
					}
				}
			}
			if tmpfsCount != 1 || mountCount != 1 {
				t.Fatalf("profile introduced additional mounts: %s", raw)
			}
		})
	}
}

// The stub records the arguments of docker create. No container is created, so
// this proves argument construction only, not isolation.
func createArgv(t *testing.T, runtime string) ([]string, error) {
	t.Helper()
	dir := t.TempDir()
	t.Setenv("FORGE_DOCKER_STUB_DIR", dir)
	binary := filepath.Join(dir, "docker-stub")
	script := `#!/bin/sh
set -eu
case "$1" in
 info) printf '%s' '{"SecurityOptions":["name=rootless"],"CgroupVersion":"2","MemoryLimit":true,"PidsLimit":true,"CpuCfsQuota":true,"CpuCfsPeriod":true}' ;;
 container)
  if test -f "$FORGE_DOCKER_STUB_DIR/argv"; then
   printf '%s' '[{"Config":{"Labels":{"forge.runtime":"1"}},"State":{"Running":true,"ExitCode":0,"StartedAt":"2026-09-08T00:00:00Z","Error":""}}]'
  else echo 'No such container' >&2;exit 1;fi ;;
 create) printf '%s\n' "$@" >"$FORGE_DOCKER_STUB_DIR/argv" ;;
 start) : ;;
 *) exit 2 ;;
esac
`
	if err := os.WriteFile(binary, []byte(script), 0700); err != nil {
		t.Fatal(err)
	}
	d := Docker{Binary: binary, WorkspaceQuota: recordingQuota{}}
	_, err := d.Start(context.Background(), JobSpec{ID: "fixture", Workspace: "/fixture", Profile: Profile{ID: "fixture", Image: "fixture@sha256:" + strings.Repeat("a", 64), MemoryBytes: 256 << 20, WorkspaceQuotaBytes: 256 << 20, CPUs: 1, PIDs: 64, User: "1000:1000", Runtime: runtime}, Command: []string{"fixture", "argument"}, Deadline: time.Now().Add(time.Minute)})
	raw, readErr := os.ReadFile(filepath.Join(dir, "argv"))
	if errors.Is(readErr, os.ErrNotExist) {
		return nil, err
	}
	if readErr != nil {
		t.Fatal(readErr)
	}
	return strings.Split(strings.TrimSpace(string(raw)), "\n"), err
}

func TestDockerRuntimeIsPassedOnlyWhenTheProfileNamesOne(t *testing.T) {
	// The complete argument list before the runtime field existed.
	base := []string{"create", "--name", "fixture", "--label", "forge.runtime=1", "--read-only", "--network", "none", "--cap-drop", "ALL", "--security-opt", "no-new-privileges", "--user", "1000:1000", "--pids-limit", "64", "--memory", "268435456", "--memory-swap", "268435456", "--cpus", "1.000", "--log-driver", "local", "--log-opt", "max-size=1m", "--log-opt", "max-file=2", "--tmpfs", "/tmp:rw,nosuid,nodev,noexec,size=67108864", "--workdir", "/workspace", "--mount", "type=bind,src=/fixture,dst=/workspace", "--init"}
	image := "fixture@sha256:" + strings.Repeat("a", 64)
	for runtime, extra := range map[string][]string{"": nil, "runc": {"--runtime", "runc"}, "runsc": {"--runtime", "runsc"}} {
		t.Run("runtime="+runtime, func(t *testing.T) {
			argv, err := createArgv(t, runtime)
			if err != nil {
				t.Fatal(err)
			}
			want := append(append(slices.Clone(base), extra...), image, "fixture", "argument")
			if !slices.Equal(argv, want) {
				t.Fatalf("docker create arguments\n got %q\nwant %q", argv, want)
			}
		})
	}
}

func TestDockerRefusesUnknownRuntimeBeforeCreate(t *testing.T) {
	for _, runtime := range []string{"kata", "RUNSC", "runsc ", "runsc,runc", "--privileged"} {
		t.Run(runtime, func(t *testing.T) {
			argv, err := createArgv(t, runtime)
			if !errors.Is(err, domain.ErrInvalid) || argv != nil {
				t.Fatalf("runtime %q reached docker create: argv=%q err=%v", runtime, argv, err)
			}
		})
	}
}

func TestProfileRuntimeIsOptionalInJSON(t *testing.T) {
	raw, err := json.Marshal(Profile{ID: "python"})
	if err != nil || strings.Contains(string(raw), "runtime") {
		t.Fatalf("an unset runtime changed the profile JSON: %s %v", raw, err)
	}
	var p Profile
	if err = json.Unmarshal([]byte(`{"id":"python","runtime":"runsc"}`), &p); err != nil || p.Runtime != RuntimeRunsc {
		t.Fatalf("runtime not read from the profile: %+v %v", p, err)
	}
}

type recordingQuota struct{}

func (recordingQuota) VerifyWorkspaceQuota(context.Context, string, int64) error { return nil }

// A created-state inspection is not proof that an already-dispatched start will
// never run. Only the caller's durable no-start-intent proof permits removal.
func TestCreatedDockerCancellationRequiresDurableNoDispatchProof(t *testing.T) {
	for _, proof := range []bool{false, true} {
		t.Run(fmt.Sprint(proof), func(t *testing.T) {
			dir := t.TempDir()
			t.Setenv("FORGE_CANCEL_STUB_DIR", dir)
			binary := filepath.Join(dir, "docker")
			script := `#!/bin/sh
set -eu
printf '%s\n' "$*" >>"$FORGE_CANCEL_STUB_DIR/calls"
case "$1 $2" in
 'container inspect') printf '%s' '[{"Config":{"Labels":{"forge.runtime":"1"}},"State":{"Running":false,"ExitCode":0,"StartedAt":"0001-01-01T00:00:00Z","Error":""}}]' ;;
 'container rm') test "$#" = 3 ;;
 'logs fixture') : ;;
 *) exit 2 ;;
esac
`
			if err := os.WriteFile(binary, []byte(script), 0700); err != nil {
				t.Fatal(err)
			}
			d := Docker{Binary: binary}
			var job Job
			var err error
			if proof {
				job, err = d.CancelNeverDispatched(context.Background(), "fixture")
			} else {
				job, err = d.Cancel(context.Background(), "fixture")
			}
			calls, _ := os.ReadFile(filepath.Join(dir, "calls"))
			if proof {
				if err != nil || !job.NeverStarted || !strings.Contains(string(calls), "container rm fixture") {
					t.Fatalf("proven never-started cancellation: %+v %v %s", job, err, calls)
				}
			} else {
				if err == nil || job.NeverStarted || strings.Contains(string(calls), "container rm") {
					t.Fatalf("ambiguous intent removed: %+v %v %s", job, err, calls)
				}
			}
		})
	}
}
