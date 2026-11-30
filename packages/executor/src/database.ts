import { Client } from 'pg';

const busy = new WeakSet<Client>();

/** Session locks require one idle, unpooled connection for the entire operation. */
export async function exclusively<T>(db: Client, work: () => Promise<T>): Promise<T> {
  if (!(db instanceof Client) || 'release' in db || busy.has(db) || db.getTransactionStatus() !== 'I') {
    throw new Error('executor requires a dedicated idle Postgres client');
  }
  busy.add(db);
  try {
    return await work();
  } finally {
    busy.delete(db);
  }
}

export async function transaction<T>(db: Client, work: () => Promise<T>): Promise<T> {
  await db.query('BEGIN');
  let value: T;
  try {
    value = await work();
  } catch (error) {
    await db.query('ROLLBACK');
    throw error;
  }
  try {
    await db.query('COMMIT');
  } catch (error) {
    // Never continue on a connection whose commit outcome is unknown.
    await db.end().catch(() => { });
    throw error;
  }
  return value;
}

export async function withLock<T>(db: Client, key: string, work: () => Promise<T>): Promise<T | undefined> {
  const lock = await db.query('SELECT pg_try_advisory_lock(hashtextextended($1,0)) AS acquired', [key]);
  if (lock.rows[0]?.acquired !== true) return undefined;
  try {
    return await work();
  } finally {
    try {
      const result = await db.query('SELECT pg_advisory_unlock(hashtextextended($1,0)) AS released', [key]);
      if (result.rows[0]?.released !== true) throw new Error('lost executor advisory lock');
    } catch (error) {
      await db.end().catch(() => { });
      throw error;
    }
  }
}
