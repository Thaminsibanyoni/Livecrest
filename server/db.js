import fs from 'node:fs';
import { cfg, prod } from './config.js';
// Postgres in production. Without DATABASE_URL (development and tests) an embedded Postgres is used.
let run, tx, close;
const schema = fs.readFileSync(new URL('./schema.sql', import.meta.url), 'utf8');
if (cfg.db) {
  const { default: pg } = await import('pg');
  const pool = new pg.Pool({ connectionString: cfg.db, max: 10, statement_timeout: 10000, ...(cfg.dbCa ? { ssl: { ca: cfg.dbCa, rejectUnauthorized: true } } : {}) });
  pool.on('error', e => console.error('db', e.message));
  await pool.query(schema);
  run = (s, p) => pool.query(s, p); close = () => pool.end();
  tx = async f => { const c = await pool.connect(); try { await c.query('BEGIN'); const r = await f((s, p) => c.query(s, p)); await c.query('COMMIT'); return r; } catch (e) { await c.query('ROLLBACK').catch(() => {}); throw e; } finally { c.release(); } };
} else {
  if (prod) throw Error('DATABASE_URL is required');
  const { PGlite } = await import('@electric-sql/pglite');
  const d = new PGlite(process.env.DEV_DB || undefined);
  await d.exec(schema);
  run = (s, p) => d.query(s, p); close = () => d.close();
  tx = f => d.transaction(t => f((s, p) => t.query(s, p)));
}
export const q = async (s, p) => (await run(s, p)).rows;
export const one = async (s, p) => (await run(s, p)).rows[0];
export const inTx = f => tx(async r => f(async (s, p) => (await r(s, p)).rows));
export { close };
