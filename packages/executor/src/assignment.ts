import { execFile } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import type { Client } from 'pg';
import { canonicalJson } from './canonicalJson.js';
import { exclusively, transaction, withLock } from './database.js';
import { ExecutorError } from './fake.js';
import { mintGrant } from './grant.js';
import { sqlLeaseStore } from './leases.js';
import { formatGoTime } from './runnerExecutor.js';
import type { RunnerBinding, RunnerClient, RunnerWorkspace, RunnerStopReceipt } from './runnerClient.js';
import type { WorkspaceBinding } from './types.js';

export interface AssignmentRequest {
  assignmentId: string;
  receiverId: string;
  binding: WorkspaceBinding;
  runner: string;
  journalId: string;
  sourceId: string;
  profileId: string;
  sourceDigest: string;
  expectedPriorEpoch: number | null;
}
type Mode = 'prepare' | 'adopt' | 'legacy-successor';
export type ScheduledAssignment = Readonly<AssignmentRequest & {
  mode: Mode;
  tenure: string
}
>;
type Adopted = {
  kind: 'adopted'
} & RunnerStopReceipt;
export type AssignmentReceipt = {
  kind: 'prepared'; workspace: RunnerWorkspace
} | Adopted;
export interface Publication {
  assignment: AssignmentRequest;
  receipt: AssignmentReceipt;
  mode: Mode
}
export interface WorkspaceOwner {
  readonly binding: Readonly<WorkspaceBinding>;
  readonly runner: string;
  readonly assignmentId: string;
  readonly receiverId: string;
}
interface LegacyEvidence {
  journalId: string;
  observedEpoch: string;
  workspaceId: string;
  tenantId: string;
  runId: string;
  sourceId: string;
  profileId: string;
  sourceDigest: string;
}
function verifyLegacy(
  req: AssignmentRequest, proof: LegacyEvidence | null | undefined): asserts proof is LegacyEvidence {
  ensure(
    req.expectedPriorEpoch !== null && proof && proof.observedEpoch === String(req.expectedPriorEpoch + 1) &&
    proof.journalId === req.journalId && proof.workspaceId === req.binding.workspaceId &&
    proof.tenantId === req.binding.tenantId && proof.runId === req.binding.runId &&
    proof.sourceId === req.sourceId && proof.profileId === req.profileId &&
    proof.sourceDigest === req.sourceDigest,
    'legacy predecessor enrollment mismatch');
}
interface AssignmentAuthority {
  legacyPredecessor?(req: AssignmentRequest): Promise<LegacyEvidence | null>;
  issue(s: ScheduledAssignment, leaseUntil: Date): Promise<RunnerBinding>;
  completedOrdinary(s: ScheduledAssignment): Promise<Adopted | null>;
}
export interface AssignmentIO extends Pick<RunnerClient, 'prepareWorkspace' | 'adoptWorkspace'> { }
const maxEpoch = 2_147_483_647;
const execute = promisify(execFile);
const journalReader = fileURLToPath(new URL('./assignmentJournal.py', import.meta.url));
const hash = /^[0-9a-f]{64}$/;

function ensure(value: unknown, diagnostic: string): asserts value {
  if (!value) throw new ExecutorError('lease_fenced', diagnostic);
}
// PostgreSQL accepts optional braces and hyphens after any four hex digits.
// Compare the 128-bit identity while keeping the original request as evidence.
export function assignmentUuid(value: unknown): string | undefined {
  if (typeof value !== 'string') return;
  const body = value.startsWith('{') && value.endsWith('}') ? value.slice(1, -1) : value;
  if (!/^(?:[0-9a-f]{4}-?){7}[0-9a-f]{4}$/i.test(body)) return;
  const hex = body.replaceAll('-', '').toLowerCase();
  return [hex.slice(0, 8), hex.slice(8, 12), hex.slice(12, 16), hex.slice(16, 20), hex.slice(20)].join('-');
}

function requireAssignmentUuid(value: string): string {
  const uuid = assignmentUuid(value);
  ensure(uuid, 'invalid assignment UUID');
  return uuid;
}

export function sameAssignmentId(left: unknown, right: unknown): boolean {
  const id = assignmentUuid(left);
  return id !== undefined && id === assignmentUuid(right);
}

function sameRequest(left: AssignmentRequest, right: AssignmentRequest): boolean {
  return sameAssignmentId(left.assignmentId, right.assignmentId) &&
    canonicalJson({ ...left, assignmentId: right.assignmentId }) === canonicalJson(right);
}

export async function readJournalIdentity(path: string): Promise<string> {
  const { stdout } = await execute('/usr/bin/python3', ['-IB', journalReader, path]);
  const identity: unknown = JSON.parse(stdout);
  ensure(typeof identity === 'string' && hash.test(identity), 'invalid runner journal identity');
  return identity;
}
export class LocalAssignmentAuthority implements AssignmentAuthority {
  constructor(
    private readonly path: string, private readonly journalId: string, private readonly signingKey: Uint8Array,
    private readonly legacy?: { sources: readonly string[]; profiles: readonly string[] }) { }
  async legacyPredecessor(req: AssignmentRequest): Promise<LegacyEvidence | null> {
    ensure(
      this.legacy?.sources.includes(req.sourceId) && this.legacy.profiles.includes(req.profileId) &&
      req.journalId === this.journalId,
      'legacy lineage outside deployment configuration');
    const { stdout } = await execute(
      '/usr/bin/python3',
      ['-IB', journalReader, this.path, JSON.stringify({ ...req, mode: 'legacy-successor' })]);
    return JSON.parse(stdout) as LegacyEvidence | null;
  }
  async issue(s: ScheduledAssignment, leaseUntil: Date): Promise<RunnerBinding> {
    ensure(
      s.journalId === this.journalId && await readJournalIdentity(this.path) === s.journalId,
      'runner journal changed');
    const now = new Date(), until = new Date(Math.min(now.getTime() + 60_000, leaseUntil.getTime() - 1000));
    ensure(until > now, 'appointment lease expired');
    const legacy = s.mode === 'legacy-successor';
    if (legacy)
      ensure(
        this.legacy?.sources.includes(s.sourceId) && this.legacy.profiles.includes(s.profileId),
        'legacy lineage outside deployment configuration');
    const extra = legacy ? {
      purpose: 'legacy_successor',
      transferId: requireAssignmentUuid(s.assignmentId),
      journalId: s.journalId,
      sourceId: s.sourceId,
      profileId: s.profileId,
      baseline: s.sourceDigest
    } :
      {};
    return {
      ...s.binding,
      capabilityGrant: mintGrant(
        {
          ...s.binding,
          ...extra,
          permissions: [legacy ? 'adopt_legacy_successor' : s.mode],
          issuedAt: formatGoTime(now),
          expiresAt: formatGoTime(until)
        },
        this.signingKey)
    };
  }
  async completedOrdinary(s: ScheduledAssignment): Promise<Adopted | null> {
    ensure(s.journalId === this.journalId, 'journal is outside the enrollment');
    const { stdout } = await execute('/usr/bin/python3', ['-IB', journalReader, this.path, JSON.stringify(s)]);
    return JSON.parse(stdout) as Adopted | null;
  }
}
export function validateReceipt(s: AssignmentRequest, mode: Mode, receipt: AssignmentReceipt): void {
  const w = receipt.workspace, b = s.binding;
  ensure(
    receipt.kind === (mode === 'prepare' ? 'prepared' : 'adopted') && w.id === b.workspaceId &&
    w.tenantId === b.tenantId && w.runId === b.runId && w.epoch === b.epoch && w.sourceId === s.sourceId &&
    w.profileId === s.profileId && hash.test(s.sourceDigest) && w.baselineSha256 === s.sourceDigest &&
    Number.isSafeInteger(w.revision) && w.revision > 0 && w.activeOperationId === '' && w.stopped === false &&
    w.released === false && w.adopting === false,
    'workspace receipt mismatch');
  if (receipt.kind === 'prepared') {
    ensure(w.revision === 1, 'initial prepare receipt revision mismatch');
  } else {
    const f = receipt.receipt;
    ensure(
      receipt.noActiveOperations === true && f.tenantId === b.tenantId && f.runId === b.runId &&
      f.kind === 'workspace_stop' && hash.test(f.sha256) &&
      f.objectKey === [f.tenantId, f.runId, f.sha256].join('/') && Number.isSafeInteger(f.byteSize) &&
      f.byteSize > 0,
      'adoption artifact receipt mismatch');
  }
}
/** Historical publications remain evidence after their receiver is revoked. The
 * last publication must match the exact assignment and binding being proved. */
export async function publishedLineage(
  db: Client, fromId: string, toId: string, binding: WorkspaceBinding, lock = false
): Promise<AssignmentRequest | undefined> {
  if (!binding || !assignmentUuid(fromId) || !assignmentUuid(toId) || !Number.isInteger(binding.epoch) ||
      binding.epoch < 1 || binding.epoch > maxEpoch) return;
  const { rows } = await db.query<Publication & { id: string }>(
    "SELECT a.id,a.request AS assignment,a.mode,o.receipt FROM executor_assignments origin " +
    "JOIN executor_assignments a ON a.workspace_id=origin.workspace_id AND a.target BETWEEN origin.target AND $3 " +
    "JOIN executor_assignment_outbox o ON o.assignment_id=a.id AND o.receiver=a.request->>'receiverId' " +
    "WHERE origin.id=$1 AND a.workspace_id=$2 AND a.phase='published' " +
    "AND a.target::text=a.request->'binding'->>'epoch' ORDER BY a.target" + (lock ? ' FOR SHARE OF a,o' : ''),
    [fromId, binding.workspaceId, binding.epoch]);
  const first = rows[0]?.assignment, last = rows.at(-1)?.assignment;
  if (!first || !last || !sameAssignmentId(first.assignmentId, fromId) || !sameAssignmentId(last.assignmentId, toId) ||
      canonicalJson(last.binding) !== canonicalJson(binding)) return;

  let previous = first.binding.epoch;
  for (const [i, { id, assignment, mode, receipt }] of rows.entries()) {
    if (!sameAssignmentId(id, assignment.assignmentId) || assignment.journalId !== first.journalId || assignment.runner !== first.runner ||
        assignment.sourceId !== first.sourceId || assignment.sourceDigest !== first.sourceDigest ||
        assignment.profileId !== first.profileId ||
        canonicalJson({ ...assignment.binding, epoch: binding.epoch }) !== canonicalJson(binding)) return;
    if (i > 0 && (mode === 'prepare' || assignment.expectedPriorEpoch !== previous ||
        assignment.binding.epoch !== previous + (mode === 'legacy-successor' ? 2 : 1))) return;
    try { validateReceipt(assignment, mode, receipt); }
    catch (error) {
      if (error instanceof ExecutorError || error instanceof TypeError) return;
      throw error;
    }
    previous = assignment.binding.epoch;
  }
  return first;
}

export async function installAssignmentSchema(db: Client): Promise<void> {
  const schema = await Promise.all(['0001_assignments.sql', '0003_legacy_enrollment.sql'].map(
    name => readFile(new URL('../sql/' + name, import.meta.url), 'utf8')));
  await exclusively(
    db,
    () => transaction(db, async () => {
      await db.query("SELECT pg_advisory_xact_lock(hashtextextended('holdfast-executor-schema',0))");
      const col = await db.query(
        "SELECT atttypid::regtype::text AS type FROM pg_attribute WHERE attrelid='workspace_leases'::regclass AND attname='epoch' AND NOT attisdropped");
      ensure(col.rows[0]?.type === 'integer', 'unsupported workspace lease epoch type');
      for (const sql of schema) await db.query(sql);
    }));
}

interface AppointmentRow {
  request: AssignmentRequest;
  mode: Mode;
  phase: string;
  tenure: string;
  revoked: boolean
}
/** Owned by the authenticated local deployment supervisor. Workloads receive only installed handles. */
export class AssignmentCoordinator {
  constructor(
    private readonly db: Client, private readonly client: AssignmentIO,
    private readonly authority: AssignmentAuthority, private readonly tenure: string,
    private readonly leader?:
      { id: string; runner: string; journal: string; verify(db: Client): Promise<void> }) { }

  private async locked<T>(workspace: string, work: () => Promise<T>): Promise<T> {
    const result =
      await exclusively(this.db, () => withLock(this.db, 'holdfast-assignment:' + workspace, async () => {
        await this.leader?.verify(this.db);
        return work();
      }));
    if (result === undefined) throw new ExecutorError('busy', 'workspace assignment is busy');
    return result;
  }
  private async appointment(req: AssignmentRequest, forUpdate = false): Promise<AppointmentRow | undefined> {
    const rows = await this.db.query<AppointmentRow>(
      'SELECT request,mode,phase,tenure,revoked FROM executor_assignments WHERE id=$1' +
      (forUpdate ? ' FOR UPDATE' : ''),
      [req.assignmentId]);
    const row = rows.rows[0];
    if (row?.mode === 'legacy-successor') {
      const proof = await this.db.query(
        'SELECT evidence FROM executor_legacy_enrollments WHERE assignment_id=$1', [req.assignmentId]);
      verifyLegacy(req, proof.rows[0]?.evidence);
    }
    if (row)
      ensure(
        row.tenure === this.tenure && sameRequest(row.request, req) && !row.revoked,
        'assignment identity mismatch');
    return row;
  }

  async schedule(req: AssignmentRequest, mode: Mode): Promise<void> {
    const b = req.binding, prior = req.expectedPriorEpoch;
    ensure(
      assignmentUuid(req.assignmentId) && hash.test(req.sourceDigest) && hash.test(req.journalId) && req.receiverId && this.tenure,
      'invalid appointment');
    if (this.leader)
      ensure(
        this.leader.journal === req.journalId && this.leader.runner === req.runner,
        'assignment outside enrolled deployment');
    const step = mode === 'legacy-successor' ? 2 : 1;
    ensure(
      mode === 'prepare' ? prior === null :
        prior !== null && Number.isSafeInteger(prior) && prior > 0 && prior <= maxEpoch &&
        b.epoch === prior + step,
      'assignment target does not follow its predecessor');
    const exhausted = prior !== null && prior > maxEpoch - step;
    ensure(
      exhausted || (Number.isInteger(b.epoch) && b.epoch > 0 && b.epoch <= maxEpoch),
      'invalid assignment epoch');
    const result = await this.locked(
      b.workspaceId,
      () => transaction(this.db, async () => {
        const existing = await this.appointment(req, true);
        if (existing) {
          ensure(existing.mode === mode, 'assignment mode changed');
          return existing.phase;
        }
        const locked = await this.db.query(
          'SELECT epoch,tenant_id,run_id,runner FROM workspace_leases WHERE workspace_id=$1 FOR UPDATE',
          [b.workspaceId]);
        const lease = locked.rows[0];
        ensure(
          prior === null ? !lease :
            lease?.epoch === prior && lease.tenant_id === b.tenantId &&
            lease.run_id === b.runId && lease.runner === req.runner,
          'unrecognized predecessor');
        if (!exhausted) {
          const pending = await this.db.query(
            "SELECT 1 FROM executor_assignments WHERE workspace_id=$1 AND NOT revoked AND phase='scheduled'",
            [b.workspaceId]);
          ensure(pending.rowCount === 0, 'workspace already has a pending appointment');
        }
        let proof: LegacyEvidence | null | undefined;
        if (mode === 'legacy-successor') {
          proof = await this.authority.legacyPredecessor?.(req);
          verifyLegacy(req, proof);
        }
        await this.leader?.verify(this.db);
        const phase = exhausted ? 'exhausted' : 'scheduled';
        await this.db.query(
          'INSERT INTO executor_assignments(id,workspace_id,target,mode,request,tenure,phase,leadership) VALUES($1,$2,$3,$4,$5,$6,$7,$8)',
          [
            req.assignmentId, b.workspaceId, exhausted ? null : b.epoch, mode, req, this.tenure, phase,
            this.leader?.id ?? null
          ]);
        if (proof)
          await this.db.query(
            'INSERT INTO executor_legacy_enrollments(assignment_id,evidence) VALUES($1,$2)',
            [req.assignmentId, proof]);
        if (!exhausted && prior !== null) {
          await this.db.query(
            'UPDATE executor_assignments SET revoked=true WHERE workspace_id=$1 AND target=$2',
            [b.workspaceId, prior]);
        }
        return phase;
      }));
    if (result === 'exhausted')
      throw new ExecutorError('lease_epoch_exhausted', 'workspace lease epoch exhausted');
  }

  private async committed(req: AssignmentRequest, mode: Mode): Promise<Publication> {
    const result = await this.db.query(
      'SELECT a.request AS assignment,a.mode,o.receipt FROM executor_assignments a ' +
      'JOIN executor_assignment_outbox o ON o.assignment_id=a.id AND o.receiver=$2 ' +
      'JOIN workspace_leases l ON (l.workspace_id,l.tenant_id,l.run_id,l.runner,l.epoch) = ($3,$4,$5,$6,a.target) ' +
      "WHERE a.id=$1 AND a.tenure=$7 AND a.phase='published' AND NOT a.revoked",
      [
        req.assignmentId, req.receiverId, req.binding.workspaceId, req.binding.tenantId, req.binding.runId,
        req.runner, this.tenure
      ]);
    const published = result.rows[0] as Publication | undefined;
    ensure(
      published && published.mode === mode && sameRequest(published.assignment, req),
      'publication unavailable');
    validateReceipt(req, mode, published.receipt);
    return published;
  }

  async publish(req: AssignmentRequest): Promise<Publication> {
    return this.locked(req.binding.workspaceId, async () => {
      const a = await this.appointment(req);
      ensure(a, 'assignment has no supervisor appointment');
      if (a.phase === 'exhausted')
        throw new ExecutorError('lease_epoch_exhausted', 'workspace lease epoch exhausted');
      if (a.phase === 'published') return this.committed(req, a.mode);
      const s = { ...req, mode: a.mode, tenure: this.tenure }, b = req.binding;
      const leases = sqlLeaseStore(this.db), until = new Date(Date.now() + 180_000);
      let lease = await leases.get(b.workspaceId);
      if (!lease && a.mode === 'prepare') {
        await leases.insert({ ...b, runner: req.runner, leaseUntil: until });
        lease = await leases.get(b.workspaceId);
      }
      ensure(
        lease && lease.tenantId === b.tenantId && lease.runId === b.runId && lease.runner === req.runner,
        'assignment lease binding mismatch');
      const atTarget = lease.epoch === b.epoch;
      let proof: Adopted | null = null;
      if (a.mode === 'adopt' && atTarget) {
        proof = await this.authority.completedOrdinary(s);
        ensure(proof, 'advanced lease lacks matching predecessor receipt');
        validateReceipt(req, a.mode, proof);
      } else {
        ensure(
          a.mode === 'prepare' ? atTarget : lease.epoch === req.expectedPriorEpoch,
          'assignment lease epoch mismatch');
      }
      // Refresh only the enrolled binding. The advance and outbox share a later commit.
      const where = 'WHERE workspace_id=$1 AND tenant_id=$2 AND run_id=$3 AND runner=$4 AND epoch=$5';
      const lineage = [b.workspaceId, b.tenantId, b.runId, req.runner, lease.epoch];
      ensure(
        (await this.db.query('UPDATE workspace_leases SET lease_until=$6 ' + where, [...lineage, until]))
          .rowCount === 1,
        'lost predecessor lease');
      await this.leader?.verify(this.db);
      const wire = await this.authority.issue(s, until);
      let receipt: AssignmentReceipt;
      if (a.mode === 'prepare')
        receipt = {
          kind: 'prepared',
          workspace: await this.client.prepareWorkspace(wire, req.sourceId, req.profileId)
        };
      else {
        receipt = { kind: 'adopted', ...await this.client.adoptWorkspace(wire) };
        if (a.mode === 'adopt') {
          proof ??= await this.authority.completedOrdinary(s);
          ensure(
            proof && canonicalJson(receipt) === canonicalJson(proof),
            'ordinary adoption receipt disagrees with journal');
        }
      }
      validateReceipt(req, a.mode, receipt);
      await transaction(this.db, async () => {
        await this.leader?.verify(this.db);
        ensure(
          (await this.appointment(req, true))?.phase === 'scheduled', 'appointment changed before publication');
        ensure(
          (await this.db.query('UPDATE workspace_leases SET epoch=$6 ' + where, [...lineage, b.epoch]))
            .rowCount === 1,
          'lease changed before publication');
        await this.db.query(
          "UPDATE executor_assignments SET phase='published' WHERE id=$1", [req.assignmentId]);
        await this.db.query(
          'INSERT INTO executor_assignment_outbox(assignment_id,receiver,receipt) VALUES($1,$2,$3)',
          [req.assignmentId, req.receiverId, receipt]);
      });
      return this.committed(req, a.mode);
    });
  }

  async deliver(
    req: AssignmentRequest,
    receiver: (p: Publication) => Promise<{ assignmentId: string; receiverId: string }>): Promise<void> {
    const published = await this.publish(req);
    const ack = await receiver(published);
    ensure(
      sameAssignmentId(ack.assignmentId, req.assignmentId) && ack.receiverId === req.receiverId,
      'wrong publication acknowledgement');
    await this.locked(req.binding.workspaceId, async () => {
      await transaction(this.db, async () => {
        await this.leader?.verify(this.db);
        await this.committed(req, published.mode);
        if (this.leader) {
          ensure(
            this.leader.journal === req.journalId && this.leader.runner === req.runner,
            'delivery outside enrolled deployment');
          // A surviving receiver has just acknowledged its complete pinned
          // publication. Only this authenticated delivery can reattach its
          // assignment after the prior supervisor loses its leadership session.
          const attached = await this.db.query(
            "UPDATE executor_assignments SET leadership=$2 WHERE id=$1 AND phase='published' AND NOT revoked",
            [req.assignmentId, this.leader.id]);
          ensure(attached.rowCount === 1, 'assignment superseded during delivery');
        }
        const updated = await this.db.query(
          'UPDATE executor_assignment_outbox SET acknowledged_at=COALESCE(acknowledged_at,now()) WHERE assignment_id=$1 AND receiver=$2',
          [ack.assignmentId, ack.receiverId]);
        ensure(updated.rowCount === 1, 'unknown publication acknowledgement');
      });
      return true;
    });
  }
}

const installed = new WeakSet<WorkspaceOwner>();
export function isInstalledOwner(value: WorkspaceOwner): boolean {
  return installed.has(value);
}

/** One instance per authenticated receiver incarnation and private scheduled request. */
export class AssignmentReceiver {
  private entry?: { receipt: string; owner: WorkspaceOwner };
  constructor(private readonly req: AssignmentRequest, private readonly mode: Mode) { }
  install(p: Publication): WorkspaceOwner {
    ensure(
      sameRequest(p.assignment, this.req) && p.mode === this.mode,
      'publication delivered to wrong receiver');
    validateReceipt(this.req, this.mode, p.receipt);
    const receipt = canonicalJson(p.receipt);
    if (this.entry) {
      ensure(this.entry.receipt === receipt, 'conflicting publication receipt');
      return this.entry.owner;
    }
    const owner = Object.freeze({
      binding: Object.freeze({ ...this.req.binding }),
      runner: this.req.runner,
      assignmentId: requireAssignmentUuid(this.req.assignmentId),
      receiverId: this.req.receiverId
    });
    installed.add(owner);
    this.entry = { receipt, owner };
    return owner;
  }
}
