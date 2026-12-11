# Design: a Firecracker backend for the runner

Status: design only. Nothing here is built or tested in Holdfast.

## Recommendation

Do not build this now. Keep rootless Docker with runc as the default, and use the gVisor trial
(`docs/evidence/isolation/`) as the next step, because it fits behind the same Docker adapter.

Build the Firecracker backend only when untrusted tenants share one host and a container escape is the risk that
matters. If it is built: one microVM per process operation, no network device, and the workspace goes in and out by
copy. Do not share the mounted workspace image with the guest. Plan about 25 working days and a root-owned helper.

## How it fits the runner

The engine starts processes only through `sandbox.Backend`
([types.go](../../runner/internal/sandbox/types.go): `Check`, `Start`, `Inspect`, `Cancel`). A `Firecracker` type
would implement it next to `Docker` ([docker.go](../../runner/internal/sandbox/docker.go)). The RPC contract
([runner.proto](../../runner/proto/runner/v1/runner.proto)) does not change: a request never names a backend, the
operator's profile does.

What the new type must keep from the Docker adapter:

| Today | Firecracker backend |
| --- | --- |
| `Check` refuses a daemon without delegated memory, PID and CPU limits | `Check` verifies `/dev/kvm`, the pinned hashes of firecracker, jailer, guest kernel and agent, and the delegated cgroup |
| `BeforeStart` commits the start intent before `docker start` | the same callback runs before `InstanceStart` |
| `OnCreated` stores a 64-digit container ID | a random 256-bit VM ID, stored before the VMM starts |
| `LogCapture` reads the Docker attach stream | the guest agent sends framed stdout and stderr over vsock |
| `Inspect` works after a runner restart, because dockerd holds the state | a small supervisor per VM writes state and exit code to disk and outlives the runner |
| `RemoveOwned` and `CancelNeverDispatched` need proof of identity | the same proofs against the VM directory and its cgroup |

The supervisor row is the largest item. `reconcileLocked` in
[engine.go](../../runner/internal/runner/engine.go) calls `Inspect` after a crash and marks the operation unknown when
the backend cannot answer. Docker gives that answer for free. Firecracker does not.

### The workspace disk

The first idea was to attach the runner's ext4 slot image to the VM as a virtio-blk disk. The current code rules out
the direct form:

- The slot stays mounted on the host for the whole life of the runner. `VerifyVolume`
  ([volume_linux.go](../../runner/internal/sandbox/volume_linux.go)) refuses a slot that is not mounted, and
  `readTree` ([files.go](../../runner/internal/runner/files.go)) reads it before and after each operation. Two
  kernels cannot mount one ext4 image at the same time without damage.
- The slot also holds the trusted baseline and the pool owner file
  ([storage.go](../../runner/internal/runner/storage.go), [engine.go](../../runner/internal/runner/engine.go)). The
  guest must not see or change them.
- Unmounting for each operation needs root each time, and the host kernel would then mount a file system that
  untrusted code wrote.

So the design copies:

1. Build a fresh 256 MiB ext4 image from the `checkout` directory with `mke2fs -d`. This needs no mount and no root.
   Attach it as a second virtio-blk disk. The root disk is read-only and built from the profile's pinned image.
2. The guest agent mounts it at `/workspace` and starts the command as UID 1000 with the profile limits.
3. When the process tree is gone, the agent sends the tree back over vsock. The runner applies the limits that
   `readTree` applies today (regular files only, file size, total size, 10,000 files) and writes the result into the
   slot.
4. `verify` gets a read-only disk built from `cleanCandidate`
   ([verification.go](../../runner/internal/runner/verification.go)) and sends nothing back but logs and the exit
   code.

A guest that controls its own kernel can lie about its files or its exit code. For files this is no worse than today,
because the command may write anything into its workspace. For `verify` it is a real limit: a guest kernel exploit
could fake a pass.

### Start time

Follow Warden: take one snapshot after the agent is ready and before any tenant data or command is bound, and restore
it for each operation with a fresh ID and nonce. The snapshot key covers kernel, agent, root disk, Firecracker
version, policy and machine size (Warden, `runtimes/firecracker/snapshot.go`). The workspace disk differs for each
operation, so it has to be swapped after the restore (`PATCH /drives/{id}`) and before the agent mounts it. Warden did
not need this step.

## Privileges

| Step | Root? | Why |
| --- | --- | --- |
| Open `/dev/kvm` | no | membership in the `kvm` group is enough |
| Build ext4 images, talk over vsock sockets | no | plain files and Unix sockets |
| Memory, PID and CPU limits per VM | no | a delegated user cgroup, as rootless Docker uses now |
| Jailer: chroot, device nodes, one host UID per VM | **yes** | needs `chroot`, `mknod`, `setuid` and mounts |
| Mount the pool slots | **yes** | as today, [mount.py](../../runner/scripts/workspace-volumes/mount.py) |
| Network device for the VM | not used | the network stays off |

Warden's outer container held eight capabilities for this: CHOWN, DAC_OVERRIDE, SETUID, SETGID, SYS_CHROOT, MKNOD,
SYS_ADMIN and KILL (Warden, `docs/firecracker-lab.md`). Holdfast would put them in one root-owned helper with fixed
arguments, installed by the operator. The runner itself stays unprivileged. Firecracker can run without the jailer as
an ordinary user, and Warden did so once for a diagnosis
(`docs/evidence/task-4/early-exit-20261110/README.md`). Then a VMM escape lands in the account that owns the signing
key and the journal, so this mode is fine for development and not for a security claim.

## Warden's measured numbers

Same host as Holdfast (i9-13900K, 32 threads, Linux 7.0), Firecracker 1.17.0, 1 vCPU, no network, both disks
read-only, other projects running. Source: Warden, `docs/evidence/runtime-startup.md`, which links the raw logs.

| Measurement | Result |
| --- | --- |
| Cold start, driver start to command acknowledged, 20 runs | p50 852.05 ms, p95 944.73 ms |
| Snapshot restore, same interval, 20 runs | p50 464.10 ms, p95 552.70 ms |
| 128 MiB VMs that each hold 48 MiB, 15 GB outer limit | 118 at once without memory pressure, pressure at the 119th, two runs |
| Idle 640 MiB VMs | at least 16 (the test stopped there) |
| Outer memory per added VM | about 76 MB idle at 128 MiB, about 88 MB idle at 640 MiB |
| gVisor on the same host, start to exec, 100 runs | p50 547.77 ms, p95 741.11 ms |

These do not predict Holdfast's cost. The commands were fixed probes
(`runtimes/firecracker/firecracker.go`, `Normalize`), no workspace was written, and no test suite ran. The gVisor row
includes Kubernetes and used a different outer limit, so it is only a rough comparison.

## Effort

About 25 working days for one person.

| Part | Days |
| --- | --- |
| Guest agent: boot, limits, command, log frames, file return | 5 |
| Supervisor: state on disk, restart, cancel, proof of exit | 6 |
| Root helper around the jailer, and its review | 4 |
| Image build from the pinned profile images, workspace disk in and out | 4 |
| Snapshots and the disk swap | 3 |
| Real tests: isolation, quota, cancel, crash matrix, overhead | 3 |

Basis: an estimate, not a measurement. Warden's Firecracker part is 4,396 lines of Go without tests, 2,598 lines of
tests and 1,193 lines of Python (line count of `runtimes/firecracker` and the `scripts/*firecracker*` files on
2026-12-11), and it runs only fixed probes. Its first start of a real guest kernel was on 2026-10-24 and failed
(`docs/evidence/task-4/live/95fa55dc0ce97d3e1b99a255a84f80e96972c71f/boot-third.md`). Boot, conformance and
snapshot tests passed on 2026-11-10. Little of it can be copied: the package is tied to Warden's run IDs, gate and lab session.

## Unproven

- Everything in the Holdfast backend: no code exists.
- The disk swap after a restore, and the cost of the copy for a full 256 MiB workspace.
- Whether `/dev/kvm` can be opened from inside the runner's rootlesskit namespace.
- Root disks from the Holdfast profile images. The Go image is 1.24 GB in the local daemon; Warden's disks were
  32 MiB.
- Linux 7.0 is outside the hosts that Firecracker 1.17 tests continuously (Warden, `docs/firecracker-lab.md`).
- Whether any real repair task runs slower. It has not been measured.
