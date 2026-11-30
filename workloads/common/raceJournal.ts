import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { appendFile, open, readFile, rename } from 'node:fs/promises';
import { join } from 'node:path';

// Linux flock follows the shared open file description. The host retains this
// lock after the helper exits, and a killed host releases it automatically.
export async function appendRaceEvent(dir: string, entry: Record<string, unknown>) {
  const path = join(dir, 'race-events.jsonl');
  const lock = await open(path + '.lock', 'a', 0o600);
  try {
    const helper = spawn('flock', ['--exclusive', '3'], { stdio: ['ignore', 'ignore', 'ignore', lock.fd] });
    const [code] = await once(helper, 'close');
    if (code !== 0) throw Error('could not lock the race journal');
    const journal = await open(path, 'a+', 0o600);
    try {
      const { size } = await journal.stat();
      const last = Buffer.alloc(1);
      if (size) await journal.read(last, 0, 1, size - 1);
      if (size && last[0] !== 0x0a) {
        const bytes = await readFile(path);
        const offset = bytes.lastIndexOf(0x0a) + 1;
        const tail = bytes.subarray(offset);
        let complete = false;
        try { complete = typeof JSON.parse(tail.toString('utf8'))?.event === 'string'; }
        catch { /* Incomplete bytes are evidence of where the writer stopped. */ }
        if (complete) await appendFile(path, '\n');
        else {
          const { runId, resource, timing, targetReadOrdinal, time } = entry;
          const fragment = { runId, resource, timing, targetReadOrdinal, time,
            event: 'journal_fragment', offset, bytesBase64: tail.toString('base64') };
          // Atomic replacement keeps either the original tail or its exact
          // bytes, even if the recovering host itself dies during the repair.
          const tmp = path + '.' + randomUUID() + '.tmp';
          const out = await open(tmp, 'wx', 0o600);
          try {
            await out.writeFile(bytes.subarray(0, offset));
            await out.writeFile(JSON.stringify(fragment) + '\n');
            await out.sync();
          } finally { await out.close(); }
          await rename(tmp, path);
          const parent = await open(dir, 'r');
          try { await parent.sync(); } finally { await parent.close(); }
        }
      }
    } finally { await journal.close(); }
    await appendFile(path, JSON.stringify(entry) + '\n', { flush: true });
  } finally { await lock.close(); }
}
