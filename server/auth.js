import { Router } from 'express';
import { z } from 'zod';
import { uploads } from './files.js';
import { cfg, mailOn } from './config.js';
import { one, q, inTx } from './db.js';
import { notify, unread } from './notify.js';
import { mail } from './integrations.js';
import { ROLES } from './roles.js';
import { Bad, allow, audit, checkPass, clearCookie, hashPass, limit, need, newTotp, open, seal, sha, startSession, token, totpStep, uuid } from './security.js';
export const auth = Router();
export const strongPass = p => { strong(pass.parse(p)); return p; };
const email = z.string().trim().toLowerCase().max(200).pipe(z.email()), pass = z.string().min(10, 'Use at least 10 characters.').max(128), code = z.string().regex(/^\d{6}$/);
const common = /^(password|qwerty|1234567890|0123456789|letmein|iloveyou|livecrest)/i;
const strong = p => { if (common.test(p) || new Set(p).size < 5) throw new Bad(400, 'That password is too easy to guess.'); };
export const me = u => u && { id: u.id, name: u.name, email: u.email, role: u.role, perms: ROLES[u.role] || [], verified: u.verified, twoStep: u.totp_on, mfa: u.mfa, handle: u.handle, bio: u.bio, town: u.town, photo: !!u.photo, prefs: u.prefs };
export const newHandle = n => (n.normalize('NFD').toLowerCase().replace(/[^a-z0-9]/g, '').slice(0, 16) || 'fan') + String(100 + Math.floor(Math.random() * 9e5));
export async function link(user, kind, note = '') {
  const t = token();
  await q('DELETE FROM mail_tokens WHERE user_id=$1 AND kind=$2', [user.id, kind]);
  await q(`INSERT INTO mail_tokens VALUES($1,$2,$3,now()+$4::int*interval '1 minute')`, [sha(t), user.id, kind, kind === 'reset' ? 30 : 1440]);
  // The token sits after #, so it is never sent to servers or written to access logs.
  const url = `${cfg.origin}/#${kind}-${t}`;
  await mail(user.email, kind === 'reset' ? `Reset your ${cfg.name} password` : `Confirm your ${cfg.name} email`, `Hi ${user.name},\n\n${note ? note + '\n\n' : ''}Open this link to ${kind === 'reset' ? 'choose a new password. It works for 30 minutes' : 'confirm your email. It works for 24 hours'}:\n${url}\n\nIf this wasn't you, ignore this email.`);
}
auth.get('/me', async (req, res) => { const u = me(req.user); if (u) { if (!u.handle) { u.handle = newHandle(u.name); await q('UPDATE users SET handle=$2 WHERE id=$1 AND handle IS NULL', [u.id, u.handle]); } u.unread = await unread(u.id); u.blocks = (await q('SELECT handle FROM blocks JOIN users ON users.id=target_id WHERE user_id=$1', [u.id])).map(r => r.handle); } res.json({ user: u, company: cfg.company, notice: cfg.notice, passOff: cfg.passOff, djShare: cfg.djShare, stdMin: cfg.stdMin, stdHour: cfg.stdHour, vipMin: cfg.vipMin, vipHour: cfg.vipHour, demos: cfg.demos, uploads: uploads.ready }); });
auth.post('/register', limit('reg', 120, 3600), async (req, res) => {
  if (!mailOn) throw new Bad(503, 'Sign-up opens soon. Please come back in a little while.');
  const b = z.object({ name: z.string().trim().min(2).max(40).regex(/^[\p{L}\p{M}\p{N} .'’-]+$/u, 'Use letters and numbers in your name.'), email, pass, consent: z.literal(true) }).parse(req.body); strong(b.pass);
  const pw = await hashPass(b.pass), id = uuid();
  const [made] = await q('INSERT INTO users(id,email,name,pass,handle) VALUES($1,$2,$3,$4,$5) ON CONFLICT DO NOTHING RETURNING *', [id, b.email, b.name, pw, newHandle(b.name)]);
  // Same answer either way, so nobody can test which emails have accounts.
  if (made) link(made, 'verify').catch(e => console.error('mail', e.message));
  else mail(b.email, `You already have a ${cfg.name} account`, 'Someone tried to register with this email. If it was you, sign in or reset your password.').catch(() => {});
  res.json({ ok: true, msg: 'Check your email for the link that opens your account.' });
});
auth.post('/verify', limit('ver', 200, 3600), async (req, res) => {
  const t = z.string().max(100).parse(req.body?.token);
  const [r] = await q(`DELETE FROM mail_tokens WHERE hash=$1 AND kind='verify' AND expires_at>now() RETURNING user_id`, [sha(t)]);
  if (!r) throw new Bad(400, 'That link is old or already used.');
  const u = await one('UPDATE users SET verified=true WHERE id=$1 RETURNING *', [r.user_id]);
  // The owner's address gets one more link, to choose the password. Finishing that makes it the first admin, so nobody can register it first and keep a password they know.
  if (cfg.admin && u.email === cfg.admin) await link(u, 'reset').catch(e => console.error('mail', e.message));
  await notify([r.user_id], 'tickets', 'Welcome. Follow a performer to hear when they go live.', 'feed', { once: 'welcome' }); res.json({ ok: true });
});
auth.post('/login', limit('login', 200, 900), async (req, res) => {
  const b = z.object({ email, pass: z.string().max(128), code: code.optional() }).parse(req.body);
  if (!allow('acct' + b.email + req.ip, 10, 900) || !allow('acct' + b.email, 60, 900)) throw new Bad(429, 'Too many tries. Wait 15 minutes.');
  const u = await one('SELECT * FROM users WHERE email=$1', [b.email]), ok = await checkPass(b.pass, u?.pass);
  const no = new Bad(401, 'Email or password is wrong.');
  if (!u || u.banned) throw no;
  if (!ok) { await audit({ user: u, ip: req.ip }, 'login_failed'); throw no; }
  if (!u.verified) { if (allow('resend' + u.id, 3, 3600)) link(u, 'verify').catch(() => {}); throw new Bad(403, 'Confirm your email first. We have sent the link again.'); }
  if (u.totp_on) {
    if (!b.code) return res.json({ needCode: true });
    const step = totpStep(open(u.totp), b.code, u.totp_last);
    const [used] = step ? await q('UPDATE users SET totp_last=$2 WHERE id=$1 AND totp_last<$2 RETURNING id', [u.id, step]) : [];
    if (!used) { await audit({ user: u, ip: req.ip }, 'code_failed'); throw new Bad(401, 'That code is wrong or already used.'); }
  }
  await startSession(res, u, u.totp_on, req); await audit({ user: u, ip: req.ip }, 'login');
  res.json({ user: me({ ...u, mfa: u.totp_on }) });
});
auth.post('/logout', need(), async (req, res) => { await q('DELETE FROM sessions WHERE hash=$1', [req.user.session]); clearCookie(res); res.json({ ok: true }); });
auth.post('/logout-all', need(), async (req, res) => { await q('DELETE FROM sessions WHERE user_id=$1', [req.user.id]); clearCookie(res); res.json({ ok: true }); });
auth.post('/forgot', limit('forgot', 60, 3600), async (req, res) => {
  if (!mailOn) throw new Bad(503, 'Password reset opens soon.');
  const e = email.parse(req.body?.email), u = await one('SELECT * FROM users WHERE email=$1', [e]);
  if (u && allow('forgot' + e, 3, 3600)) link(u, 'reset').catch(x => console.error('mail', x.message));
  res.json({ ok: true, msg: 'If that email has an account, a reset link is on its way.' });
});
auth.post('/reset', limit('reset', 60, 3600), async (req, res) => {
  const b = z.object({ token: z.string().max(100), pass }).parse(req.body); strong(b.pass); const pw = await hashPass(b.pass);
  await inTx(async t => {
    const [r] = await t(`DELETE FROM mail_tokens WHERE hash=$1 AND kind='reset' AND expires_at>now() RETURNING user_id`, [sha(b.token)]);
    if (!r) throw new Bad(400, 'That link is old or already used.');
    await t('UPDATE users SET pass=$2,verified=true WHERE id=$1', [r.user_id, pw]); await t('DELETE FROM sessions WHERE user_id=$1', [r.user_id]); if (cfg.admin) await t(`UPDATE users SET role='admin' WHERE id=$1 AND email=$2 AND NOT EXISTS(SELECT 1 FROM users WHERE role='admin')`, [r.user_id, cfg.admin]);
  });
  res.json({ ok: true });
});
auth.post('/two-step/start', need(), limit('2fa', 10, 900), async (req, res) => {
  if (req.user.totp_on) throw new Bad(409, 'Two-step sign-in is already on.');
  if (!await checkPass(z.string().max(128).parse(req.body?.pass), req.user.pass)) throw new Bad(401, 'Password is wrong.');
  const s = newTotp(); await q('UPDATE users SET totp=$2 WHERE id=$1 AND NOT totp_on', [req.user.id, seal(s)]);
  res.json({ secret: s, uri: `otpauth://totp/${cfg.name}:${encodeURIComponent(req.user.email)}?secret=${s}&issuer=${cfg.name}` });
});
auth.post('/two-step/confirm', need(), limit('2fac', 10, 900), async (req, res) => {
  const c = code.parse(req.body?.code), u = req.user; if (!u.totp || u.totp_on) throw new Bad(400, 'Start again.');
  const step = totpStep(open(u.totp), c, u.totp_last); if (!step) throw new Bad(401, 'That code is wrong.');
  await q('UPDATE users SET totp_on=true,totp_last=$2 WHERE id=$1', [u.id, step]);
  await q('DELETE FROM sessions WHERE user_id=$1', [u.id]); await startSession(res, u, true, req); await audit(req, 'two_step_on'); res.json({ ok: true });
});
