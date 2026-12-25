import crypto from 'node:crypto';
import { promisify } from 'node:util';
import { cfg, prod } from './config.js';
import { one, q } from './db.js';
const scrypt = promisify(crypto.scrypt), P = { N: 65536, r: 8, p: 1, maxmem: 128 * 1024 * 1024 };
export const uuid = () => crypto.randomUUID();
export const token = () => crypto.randomBytes(32).toString('base64url');
export const sha = s => crypto.createHash('sha256').update(s).digest('hex');
export const same = (a, b) => { a = Buffer.from(String(a)); b = Buffer.from(String(b)); return a.length === b.length && crypto.timingSafeEqual(a, b); };

// Password hashing takes 64 MB each, so only a few run at once: a login flood cannot exhaust memory.
let busy = 0; const wait = [];
async function slot(f) {
  if (busy >= 3) { if (wait.length > 40) throw new Bad(503, 'Busy right now. Try again in a moment.'); await new Promise(r => wait.push(r)); } else busy++;
  try { return await f(); } finally { const n = wait.shift(); n ? n() : busy--; }
}
export const hashPass = async p => { const s = crypto.randomBytes(16); return s.toString('hex') + ':' + (await slot(() => scrypt(p, s, 32, P))).toString('hex'); };
const decoy = '00'.repeat(16) + ':' + '00'.repeat(32);
export const checkPass = async (p, h) => { const [s, k] = (h || decoy).split(':'); const ok = same((await slot(() => scrypt(p, Buffer.from(s, 'hex'), 32, P))).toString('hex'), k); return ok && !!h; };

// AES-256-GCM for secrets at rest: stream keys and two-step codes.
export const seal = t => { const iv = crypto.randomBytes(12), c = crypto.createCipheriv('aes-256-gcm', cfg.key, iv), d = Buffer.concat([c.update(t, 'utf8'), c.final()]); return Buffer.concat([iv, c.getAuthTag(), d]).toString('base64'); };
export const open = s => { const b = Buffer.from(s, 'base64'), d = crypto.createDecipheriv('aes-256-gcm', cfg.key, b.subarray(0, 12)); d.setAuthTag(b.subarray(12, 28)); return d.update(b.subarray(28), undefined, 'utf8') + d.final('utf8'); };

// Two-step sign-in (TOTP, RFC 6238). Returns the time step so that a code works only once.
const B32 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
export const newTotp = () => [...crypto.randomBytes(32)].map(b => B32[b & 31]).join('');
export function totp(secret, step) {
  let bits = ''; for (const c of secret) bits += B32.indexOf(c).toString(2).padStart(5, '0');
  const key = Buffer.from(bits.match(/.{8}/g).map(b => parseInt(b, 2))), m = Buffer.alloc(8); m.writeBigUInt64BE(BigInt(step));
  const h = crypto.createHmac('sha1', key).update(m).digest(), o = h[19] & 15;
  return String((h.readUInt32BE(o) & 0x7fffffff) % 1e6).padStart(6, '0');
}
export const totpStep = (secret, code, last) => { const n = Math.floor(Date.now() / 30000); return [n - 1, n, n + 1].find(s => s > Number(last) && same(totp(secret, s), code)); };

export class Bad extends Error { constructor(status, msg) { super(msg); this.status = status; } }

// Sessions: a random token in an HttpOnly cookie. Only its hash is stored.
export const COOKIE = prod ? '__Host-sid' : 'sid';
export const readCookie = req => (req.headers.cookie || '').split(/;\s*/).find(c => c.startsWith(COOKIE + '='))?.slice(COOKIE.length + 1);
const opts = { httpOnly: true, secure: prod, sameSite: 'lax', path: '/' };
export async function startSession(res, user, mfa, req) {
  const t = token(), days = user.role === 'admin' ? 0.5 : 14;
  await q(`INSERT INTO sessions(hash,user_id,mfa,expires_at,agent,ip) VALUES($1,$2,$3,now()+$4::int*interval '1 minute',$5,$6)`, [sha(t), user.id, mfa, days * 1440, String(req?.headers['user-agent'] || '').slice(0, 250), req?.ip || '']);
  res.cookie(COOKIE, t, { ...opts, maxAge: days * 864e5 });
}
export const clearCookie = res => res.clearCookie(COOKIE, opts);
export async function userOf(req) {
  const t = readCookie(req); if (!t || t.length > 100) return null;
  return await one(`SELECT u.*,s.hash AS session,s.mfa FROM sessions s JOIN users u ON u.id=s.user_id WHERE s.hash=$1 AND s.expires_at>now() AND NOT u.banned`, [sha(t)]) || null;
}
export const need = (...roles) => (req, _res, next) => {
  if (!req.user) throw new Bad(401, 'Sign in first.');
  if (roles.length && !roles.includes(req.user.role)) throw new Bad(403, 'You do not have access to this.');
  if (req.user.role === 'admin' && roles.includes('admin') && !req.user.mfa) throw new Bad(403, 'Turn on two-step sign-in, then sign in again to use the control room.');
  next();
};

// CSRF: every change must come from our own pages. Browsers cannot forge Origin or add this header cross-site.
export function sameSite(req, _res, next) {
  if (['GET', 'HEAD', 'OPTIONS'].includes(req.method)) return next();
  if (req.headers.origin !== cfg.origin || req.headers['x-app'] !== '1') throw new Bad(403, 'Request blocked.');
  next();
}
const hits = new Map();
setInterval(() => { const n = Date.now(); for (const [k, v] of hits) if (v.end < n) hits.delete(k); }, 60000).unref();
export function allow(key, max, secs) {
  const n = Date.now(); let h = hits.get(key);
  if (!h || h.end < n) { if (hits.size > 200000) return false; hits.set(key, h = { c: 0, end: n + secs * 1000 }); }
  return ++h.c <= max;
}
export const limit = (name, max, secs) => (req, _res, next) => { if (!allow(name + (req.user?.id || req.ip), max, secs)) throw new Bad(429, 'Too many tries. Wait a little and try again.'); next(); };
export const audit = (req, action, detail = {}) => q('INSERT INTO audit(user_id,action,detail,ip) VALUES($1,$2,$3,$4)', [req.user?.id || null, action, JSON.stringify(detail), req.ip || null]);
