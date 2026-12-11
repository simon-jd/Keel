package runnerclient

// Opt-in tests for the gVisor trial. They drive the production Docker adapter
// against the separate daemon of scripts/gvisor/spike-docker.sh. The engine needs
// the volume pool, which only root can mount, so these tests stop at the adapter
// and make no claim about the workspace size limit. With a pool, the complete
// runner test in docker_integration_test.go runs under either runtime.
// scripts/gvisor/run-tests.sh sets the environment and enters the user namespace.

import (
	"bytes"
	"context"
	"crypto/rand"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"strconv"
	"strings"
	"testing"
	"time"

	"holdfast/runner/internal/sandbox"
)

const spikeImage = "python@sha256:229a2c5bfa27522db7815ea81f9bed70af17ccb9de9fc7ad142b1877b5830d36"

var spikeRuntimes = []string{sandbox.RuntimeRunc, sandbox.RuntimeRunsc}

type noWorkspaceQuota struct{}

func (noWorkspaceQuota) VerifyWorkspaceQuota(context.Context, string, int64) error { return nil }

type spike struct {
	docker  *sandbox.Docker
	runtime string
}

func newSpike(t *testing.T, runtime string) spike {
	t.Helper()
	host := os.Getenv("HOLDFAST_GVISOR_DOCKER_HOST")
	if host == "" {
		t.Skip("set HOLDFAST_GVISOR_DOCKER_HOST, see scripts/gvisor/run-tests.sh")
	}
	if os.Geteuid() != 0 {
		t.Fatal("files of the container user are readable only from the daemon's user namespace: use scripts/gvisor/run-tests.sh")
	}
	return spike{docker: &sandbox.Docker{Host: host, WorkspaceQuota: noWorkspaceQuota{}}, runtime: runtime}
}

// workspace copies a fixture with the modes the runner gives a checkout.
func (s spike) workspace(t *testing.T, fixture string) string {
	t.Helper()
	directory := filepath.Join(shortDir(t), "checkout")
	if err := os.CopyFS(directory, os.DirFS(filepath.Join("../../testdata/repairs", fixture))); err != nil {
		t.Fatal(err)
	}
	if err := filepath.WalkDir(directory, func(path string, entry os.DirEntry, err error) error {
		if err != nil {
			return err
		}
		if entry.IsDir() {
			return os.Chmod(path, 0777)
		}
		return os.Chmod(path, 0666)
	}); err != nil {
		t.Fatal(err)
	}
	return directory
}

// start uses the limits of the deployed Python profiles.
func (s spike) start(t *testing.T, workspace string, verify bool, command ...string) (sandbox.Job, string) {
	t.Helper()
	nonce := make([]byte, 8)
	if _, err := rand.Read(nonce); err != nil {
		t.Fatal(err)
	}
	graders, err := filepath.Abs("../../testdata/graders")
	if err != nil {
		t.Fatal(err)
	}
	id := "gvisor-trial-" + hex.EncodeToString(nonce)
	profile := sandbox.Profile{ID: "python", Image: spikeImage, User: "1000:1000", MemoryBytes: 256 << 20, WorkspaceQuotaBytes: 256 << 20, CPUs: 1, PIDs: 64, TrustedTestsDir: graders, Runtime: s.runtime}
	job, err := s.docker.Start(context.Background(), sandbox.JobSpec{ID: id, Workspace: workspace, Profile: profile, Command: command, Deadline: time.Now().Add(45 * time.Second), TrustedVerification: verify})
	if err != nil {
		t.Fatal(err)
	}
	if !job.Started {
		t.Fatalf("start of %s was not confirmed", id)
	}
	t.Cleanup(func() {
		if out, err := exec.Command("docker", "--host", s.docker.Host, "rm", "--force", id).CombinedOutput(); err != nil {
			t.Errorf("remove %s: %v %s", id, err, out)
		}
	})
	return job, id
}

func (s spike) wait(t *testing.T, id string) sandbox.Job {
	t.Helper()
	for end := time.Now().Add(45 * time.Second); time.Now().Before(end); time.Sleep(20 * time.Millisecond) {
		job, err := s.docker.Inspect(context.Background(), id)
		if err != nil {
			t.Fatal(err)
		}
		if !job.Running {
			return job
		}
	}
	t.Fatalf("%s did not finish", id)
	return sandbox.Job{}
}

func (s spike) python(t *testing.T, workspace, code string) (sandbox.Job, string) {
	t.Helper()
	_, id := s.start(t, workspace, false, "python", "-I", "-B", "-c", code)
	return s.wait(t, id), id
}

type containerState struct {
	OOMKilled             bool
	Pid                   int
	StartedAt, FinishedAt time.Time
}

func inspectContainer(t *testing.T, host, id, format string, into any) {
	t.Helper()
	out, err := exec.Command("docker", "--host", host, "container", "inspect", "--format", "{{json "+format+"}}", id).CombinedOutput()
	if err == nil {
		err = json.Unmarshal(out, into)
	}
	if err != nil {
		t.Fatalf("inspect %s of %s: %v %s", format, id, err, out)
	}
}

// gvisorSandboxPID replaces docker top, which matches the guest's process IDs
// against host processes and therefore lists unrelated processes under runsc.
func gvisorSandboxPID(t *testing.T, host, id string) int {
	t.Helper()
	var state containerState
	inspectContainer(t, host, id, ".State", &state)
	if state.Pid <= 0 {
		t.Fatalf("no running sandbox process for %s", id)
	}
	return state.Pid
}

func checkHostLimits(t *testing.T, cgroup string) {
	t.Helper()
	for name, want := range map[string]string{"memory.max": "268435456", "memory.swap.max": "0", "pids.max": "64", "cpu.max": "100000 100000"} {
		value, err := os.ReadFile(filepath.Join(cgroup, name))
		if err != nil || strings.TrimSpace(string(value)) != want {
			t.Fatalf("host limit %s=%q, want %q: %v", name, value, want, err)
		}
	}
}

// Under runsc the limit counts host tasks of the sandbox, gVisor's own threads
// included. When none are left the sandbox ends; the guest sees no EAGAIN.
const gvisorForkProgram = `import os,signal
for count in range(1,81):
 if os.fork()==0:
  while True: signal.pause()
 print('FORGE_FORKED',count,flush=True)`

func checkGvisorForks(t *testing.T, job sandbox.Job) {
	t.Helper()
	forked := strings.Count(string(job.Output), "FORGE_FORKED")
	if job.Running || job.ExitCode == 0 || forked == 0 || forked >= 64 {
		t.Fatalf("host task limit did not end the sandbox: exit=%d forked=%d", job.ExitCode, forked)
	}
	t.Logf("host task limit ended the sandbox: exit=%d forked_children=%d", job.ExitCode, forked)
}

func TestDockerAdapterIsolationAndCancellationPerRuntime(t *testing.T) {
	for _, runtime := range spikeRuntimes {
		t.Run(runtime, func(t *testing.T) {
			s := newSpike(t, runtime)
			gvisor := runtime == sandbox.RuntimeRunsc
			workspace := s.workspace(t, "clamp/source")
			job, id := s.python(t, workspace, isolationProgram(gvisor))
			if job.ExitCode != 0 {
				t.Fatalf("isolation program: exit=%d %s", job.ExitCode, job.Output)
			}
			t.Logf("isolation: %s", job.Output)
			var used string
			if inspectContainer(t, s.docker.Host, id, ".HostConfig.Runtime", &used); used != runtime {
				t.Fatalf("container ran under %q, want %q", used, runtime)
			}
			private := filepath.Join(workspace, "private/secret.txt")
			if content, err := os.ReadFile(private); err != nil || string(content) != "private-content" {
				t.Fatalf("host cannot read the task's private file: %q %v", content, err)
			}
			if gvisor {
				job, _ = s.python(t, workspace, gvisorForkProgram)
				checkGvisorForks(t, job)
			}

			// Cancel a parent and a child that ignores SIGTERM.
			_, id = s.start(t, workspace, false, "python", "-I", "-B", "-c", `import subprocess,sys,time
child=subprocess.Popen([sys.executable,'-I','-B','-c',"import signal,time; signal.signal(signal.SIGTERM,signal.SIG_IGN); open('child-ready','w').close(); time.sleep(40)"])
time.sleep(40)`)
			for end := time.Now().Add(10 * time.Second); ; time.Sleep(20 * time.Millisecond) {
				if _, err := os.Stat(filepath.Join(workspace, "child-ready")); err == nil {
					break
				}
				if time.Now().After(end) {
					t.Fatal("the child never started")
				}
			}
			raw, err := os.ReadFile("/proc/" + strconv.Itoa(gvisorSandboxPID(t, s.docker.Host, id)) + "/cgroup")
			_, group, found := strings.Cut(strings.TrimSpace(string(raw)), "0::/")
			if err != nil || !found || !strings.HasPrefix(filepath.Base(group), "docker-") {
				t.Fatalf("container has no cgroup of its own: %q %v", raw, err)
			}
			cgroup := filepath.Join("/sys/fs/cgroup", group)
			checkHostLimits(t, cgroup)
			before, err := os.ReadFile(filepath.Join(cgroup, "cgroup.procs"))
			if err != nil || len(strings.Fields(string(before))) < 3 {
				t.Fatalf("expected at least three host processes: %q %v", before, err)
			}
			tasks, _ := os.ReadFile(filepath.Join(cgroup, "pids.current"))
			memory, _ := os.ReadFile(filepath.Join(cgroup, "memory.current"))
			t.Logf("two sleeping Python processes: host_tasks=%s memory_bytes=%s", bytes.TrimSpace(tasks), bytes.TrimSpace(memory))
			job, err = s.docker.Cancel(context.Background(), id)
			if err != nil || job.Running || !job.Interrupted {
				t.Fatalf("cancel: %+v %v", job, err)
			}
			after, err := os.ReadFile(filepath.Join(cgroup, "cgroup.procs"))
			if !errors.Is(err, os.ErrNotExist) && (err != nil || len(strings.Fields(string(after))) != 0) {
				t.Fatalf("processes survived the cancellation: %q %v", after, err)
			}
			t.Logf("cancel: host processes before=%d after=0 exit=%d", len(strings.Fields(string(before))), job.ExitCode)
		})
	}
}

// The parent asks a child process to allocate memory. Under runc the kernel kills
// only the child. Under runsc the guest's memory belongs to the sandbox process,
// so the limit ends the whole container.
const allocateInChild = `import subprocess,sys
child=subprocess.run([sys.executable,'-I','-B','-c','x=bytearray(%d*1024*1024);print("ALLOCATED",len(x),flush=True)'])
print('PARENT_ALIVE child=%%d'%%child.returncode,flush=True)`

func TestRunscMemoryLimitKillsOverAllocation(t *testing.T) {
	allocate := func(runtime string, mebibytes int) (sandbox.Job, containerState) {
		s := newSpike(t, runtime)
		job, id := s.python(t, s.workspace(t, "clamp/source"), fmt.Sprintf(allocateInChild, mebibytes))
		var state containerState
		inspectContainer(t, s.docker.Host, id, ".State", &state)
		t.Logf("runtime=%s allocation=%dMiB limit=256MiB exit=%d OOMKilled=%t output=%q", runtime, mebibytes, job.ExitCode, state.OOMKilled, job.Output)
		return job, state
	}
	// An allocation below the limit passes, so the kill below is the limit's work.
	if job, _ := allocate(sandbox.RuntimeRunsc, 128); job.ExitCode != 0 || !strings.Contains(string(job.Output), "ALLOCATED 134217728") {
		t.Fatal("allocation below the limit failed")
	}
	job, state := allocate(sandbox.RuntimeRunsc, 320)
	if job.ExitCode != 137 || !state.OOMKilled || strings.Contains(string(job.Output), "ALLOCATED") {
		t.Fatal("allocation above the limit was not killed by the memory limit")
	}
	if strings.Contains(string(job.Output), "PARENT_ALIVE") {
		t.Fatal("the parent survived: the limit did not end the whole sandbox")
	}
	// The same program under runc keeps the difference on record.
	if job, _ = allocate(sandbox.RuntimeRunc, 320); !strings.Contains(string(job.Output), "PARENT_ALIVE child=-9") {
		t.Fatal("under runc the kernel was expected to kill only the child")
	}
}

type overheadRow struct {
	Runtime    string  `json:"runtime"`
	Repetition int     `json:"repetition"` // 0 is the warm-up and is left out of the summary
	Metric     string  `json:"metric"`
	Millis     float64 `json:"ms"`
}

// TestIsolationOverheadMeasurement writes one JSON line per measured value to
// HOLDFAST_ISOLATION_ROWS. The runtimes take turns inside every repetition.
func TestIsolationOverheadMeasurement(t *testing.T) {
	path := os.Getenv("HOLDFAST_ISOLATION_ROWS")
	if path == "" {
		t.Skip("set HOLDFAST_ISOLATION_ROWS to a new file")
	}
	file, err := os.OpenFile(path, os.O_CREATE|os.O_EXCL|os.O_WRONLY, 0644)
	if err != nil {
		t.Fatal(err)
	}
	defer file.Close()
	encoder := json.NewEncoder(file)
	const repetitions = 10
	for repetition := 0; repetition <= repetitions; repetition++ {
		for i := range spikeRuntimes {
			s := newSpike(t, spikeRuntimes[(repetition+i)%len(spikeRuntimes)])
			record := func(metric string, elapsed time.Duration) {
				if err := encoder.Encode(overheadRow{s.runtime, repetition, metric, float64(elapsed.Microseconds()) / 1000}); err != nil {
					t.Fatal(err)
				}
			}
			workspace := s.workspace(t, "clamp/source")
			began := time.Now()
			_, id := s.start(t, workspace, false, "true")
			record("true_start_confirmed", time.Since(began))
			if job := s.wait(t, id); job.ExitCode != 0 {
				t.Fatalf("true failed under %s: %+v", s.runtime, job)
			}
			for _, task := range []string{"clamp", "expiry", "ranges"} {
				workspace = s.workspace(t, task+"/expected")
				for _, suite := range []string{"target", "regression"} {
					_, id = s.start(t, workspace, true, "python", "-I", "-B", "/holdfast-tests/check.py", task, suite)
					if job := s.wait(t, id); job.ExitCode != 0 {
						t.Fatalf("%s %s failed under %s: exit=%d %s", task, suite, s.runtime, job.ExitCode, job.Output)
					}
					var state containerState
					inspectContainer(t, s.docker.Host, id, ".State", &state)
					record("tests_"+task+"_"+suite, state.FinishedAt.Sub(state.StartedAt))
				}
			}
		}
	}
}
