import { readdir, readFile } from 'node:fs/promises';
import { setTimeout as sleep } from 'node:timers/promises';

async function descendantPids(root: number): Promise<number[]> {
  const children = new Map<number, number[]>();
  let names: string[] = [];
  try {
    names = await readdir('/proc');
  } catch {
    return [];
  }
  for (const name of names) {
    if (!/^\d+$/.test(name)) continue;
    const pid = Number(name);
    if (pid <= 1 || pid === root) continue;
    let text = '';
    try {
      text = await readFile(`/proc/${pid}/stat`, 'utf8');
    } catch {
      continue;
    }
    const parent = Number(text.split(') ')[1]?.split(' ')[1]);
    if (!Number.isInteger(parent)) continue;
    const list = children.get(parent) ?? [];
    list.push(pid);
    children.set(parent, list);
  }
  const found: number[] = [];
  const pending = [...(children.get(root) ?? [])];
  while (pending.length > 0) {
    const pid = pending.pop();
    if (pid === undefined || pid <= 1) continue;
    found.push(pid);
    pending.push(...(children.get(pid) ?? []));
  }
  return found;
}

function gone(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return false;
  } catch {
    return true;
  }
}

/** Stop helper processes this host spawned. The study runner is not in this group. */
export async function killDescendants(root = process.pid): Promise<void> {
  const pids = await descendantPids(root);
  for (const pid of pids) {
    try { process.kill(pid, 'SIGTERM'); } catch { /* already exited */ }
  }
  const soft = Date.now() + 1500;
  while (Date.now() < soft && pids.some(pid => !gone(pid))) await sleep(50);
  for (const pid of pids) {
    if (!gone(pid)) {
      try { process.kill(pid, 'SIGKILL'); } catch { /* already exited */ }
    }
  }
  const hard = Date.now() + 1000;
  while (Date.now() < hard && pids.some(pid => !gone(pid))) await sleep(50);
}
