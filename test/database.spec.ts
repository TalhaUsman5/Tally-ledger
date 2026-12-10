import { afterAll, describe, expect, it } from 'vitest';
import { testDatabase } from './db-helpers.js';

describe('Database pool', () => {
  const db = testDatabase(2);
  afterAll(() => db.close());

  // Neon (and most proxies) close idle connections. Without a pool 'error'
  // handler Node treats that as an uncaught error and the process dies.
  it('survives an idle connection being killed by the server', async () => {
    const pid = (await db.sql.one<{ pid: number }>(`SELECT pg_backend_pid() AS pid`)).pid; // client goes back idle
    const killer = testDatabase(1);
    try {
      await killer.sql.exec(`SELECT pg_terminate_backend($1)`, [pid]);
    } finally {
      await killer.close();
    }
    await new Promise((r) => setTimeout(r, 200)); // let the 'error' event fire
    expect((await db.sql.one<{ ok: number }>(`SELECT 1 AS ok`)).ok).toBe(1);
  });
});
