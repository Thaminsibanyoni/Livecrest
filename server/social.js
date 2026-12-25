import express, { Router } from 'express';
import { z } from 'zod';
import { cfg } from './config.js';
import { inTx, one, q } from './db.js';
import { strongPass } from './auth.js';
import { cleanJpeg, listPosts } from './feed.js';
import { cleanText } from './live.js';
import { KINDS, notify, unread } from './notify.js';
import { pub } from './shop.js';
import { Bad, audit, checkPass, clearCookie, hashPass, limit, need, token } from './security.js';
export const social = Router();
const H = z.string().trim().toLowerCase().max(25).transform(s => s.replace(/^@/, '')).pipe(z.string().regex(/^[a-z0-9_]{3,24}$/, 'That name does not exist.'));
const who = async (h, me) => { const u = await one(`SELECT * FROM users WHERE handle=$1 AND NOT banned AND NOT EXISTS(SELECT 1 FROM blocks WHERE user_id=users.id AND target_id=$2)`, [H.parse(h), me || null]); if (!u) throw new Bad(404, 'This profile is not here.'); return u; };
// Profiles show only what people chose to share. Email, tickets and money never leave the owner's own portal.
social.get('/u/:h', async (req, res) => {
  const me = req.user?.id || null, u = await who(req.params.h, me), a = await one(`SELECT stage_name,kind,genre FROM applications WHERE user_id=$1 AND status='approved' ORDER BY created_at DESC LIMIT 1`, [u.id]);
  const c = await one(`SELECT (SELECT count(*)::int FROM follows WHERE target_id=$1) AS followers,(SELECT count(*)::int FROM follows WHERE user_id=$1) AS follows,EXISTS(SELECT 1 FROM follows WHERE user_id=$2 AND target_id=$1) AS following,EXISTS(SELECT 1 FROM blocks WHERE user_id=$2 AND target_id=$1) AS blocked,(SELECT count(*)::int FROM likes l JOIN posts p ON p.id=l.post_id WHERE p.user_id=$1 AND NOT p.hidden) AS likes`, [u.id, me]);
  res.json({ user: { handle: u.handle, name: a?.stage_name || u.name, bio: u.bio, town: u.town, photo: !!u.photo, role: u.role, kind: a?.kind || null, genre: a?.genre || null, mine: u.id === me, ...c }, posts: await listPosts(me, 'p.user_id=$2', [u.id], 60), shows: u.role === 'fan' ? [] : await q(`SELECT ${pub} FROM events e WHERE dj_id=$1 AND status IN('onsale','live') AND ends_at>now() ORDER BY starts_at LIMIT 8`, [u.id]) });
});
social.get('/u/:h/photo', async (req, res) => { const u = await who(req.params.h, req.user?.id); if (!u.photo) throw new Bad(404, 'No photo.'); res.set({ 'Content-Type': 'image/jpeg', 'X-Content-Type-Options': 'nosniff', 'Content-Security-Policy': "default-src 'none'; sandbox", 'Cache-Control': 'private, max-age=300' }).send(Buffer.from(u.photo)); });
social.get('/u/:h/list', need(), limit('list', 60, 60), async (req, res) => {
  const u = await who(req.params.h, req.user.id), out = z.enum(['followers', 'following']).parse(req.query.of) === 'followers' ? ['f.target_id=$1', 'f.user_id'] : ['f.user_id=$1', 'f.target_id'];
  res.json({ people: await q(`SELECT u.handle,u.name,u.role,(u.photo IS NOT NULL) AS photo,EXISTS(SELECT 1 FROM follows WHERE user_id=$2 AND target_id=u.id) AS following,u.id=$2 AS mine FROM follows f JOIN users u ON u.id=${out[1]} WHERE ${out[0]} AND NOT u.banned ORDER BY f.created_at DESC LIMIT 200`, [u.id, req.user.id]) });
});
social.get('/search', limit('search', 60, 60), async (req, res) => {
  const s = z.string().trim().min(1).max(40).parse(req.query.q).replace(/^@/, '').replace(/[\\%_]/g, '\\$&');
  res.json({ people: await q(`SELECT u.handle,coalesce((SELECT stage_name FROM applications WHERE user_id=u.id AND status='approved' LIMIT 1),u.name) AS name,u.role,(u.photo IS NOT NULL) AS photo,(SELECT count(*)::int FROM follows WHERE target_id=u.id) AS followers FROM users u WHERE u.handle IS NOT NULL AND u.verified AND NOT u.banned AND (u.handle LIKE lower($1) OR u.name ILIKE $1 OR EXISTS(SELECT 1 FROM applications WHERE user_id=u.id AND status='approved' AND stage_name ILIKE $1)) AND NOT EXISTS(SELECT 1 FROM blocks WHERE user_id=u.id AND target_id=$2) ORDER BY (u.role='dj') DESC,followers DESC LIMIT 12`, [s + '%', req.user?.id || null]) });
});
social.get('/suggest', async (req, res) => res.json({ people: await q(`SELECT u.handle,a.stage_name AS name,a.genre,u.role,(u.photo IS NOT NULL) AS photo,(SELECT count(*)::int FROM follows WHERE target_id=u.id) AS followers FROM users u JOIN LATERAL(SELECT stage_name,genre FROM applications WHERE user_id=u.id AND status='approved' LIMIT 1) a ON true WHERE u.role='dj' AND u.handle IS NOT NULL AND NOT u.banned AND u.id IS DISTINCT FROM $1 AND NOT EXISTS(SELECT 1 FROM follows WHERE user_id=$1 AND target_id=u.id) AND NOT EXISTS(SELECT 1 FROM blocks WHERE (user_id=$1 AND target_id=u.id) OR (user_id=u.id AND target_id=$1)) ORDER BY followers DESC LIMIT 8`, [req.user?.id || null]) }));
social.post('/follow', need(), limit('follow', 100, 3600), async (req, res) => {
  const b = z.object({ handle: z.string(), on: z.boolean() }).parse(req.body), u = await who(b.handle, req.user.id); if (u.id === req.user.id) throw new Bad(400, 'You cannot follow yourself.');
  await q(b.on ? 'INSERT INTO follows(user_id,target_id) VALUES($1,$2) ON CONFLICT DO NOTHING' : 'DELETE FROM follows WHERE user_id=$1 AND target_id=$2', [req.user.id, u.id]);
  if (b.on) await notify([u.id], 'follows', `${req.user.name} started following you.`, 'u-' + req.user.handle, { actor: req.user.handle, once: 'follow' + req.user.id }); res.json({ followers: (await one('SELECT count(*)::int n FROM follows WHERE target_id=$1', [u.id])).n });
});
social.post('/block', need(), limit('block', 60, 3600), async (req, res) => {
  const b = z.object({ handle: H, on: z.boolean() }).parse(req.body), u = await one('SELECT id FROM users WHERE handle=$1 AND id<>$2', [b.handle, req.user.id]); if (!u) throw new Bad(404, 'This profile is not here.');
  await inTx(async t => { await t(b.on ? 'INSERT INTO blocks VALUES($1,$2) ON CONFLICT DO NOTHING' : 'DELETE FROM blocks WHERE user_id=$1 AND target_id=$2', [req.user.id, u.id]); if (b.on) await t('DELETE FROM follows WHERE (user_id=$1 AND target_id=$2) OR (user_id=$2 AND target_id=$1)', [req.user.id, u.id]); }); res.json({ ok: true });
});
// Notifications
social.get('/notices', need(), async (req, res) => res.json({ notices: await q('SELECT id,kind,actor,body,link,seen,created_at FROM notices WHERE user_id=$1 ORDER BY created_at DESC LIMIT 80', [req.user.id]), unread: await unread(req.user.id), push: cfg.vapid.pub || null }));
social.post('/notices/seen', need(), async (req, res) => { await q('UPDATE notices SET seen=true WHERE user_id=$1 AND NOT seen', [req.user.id]); res.json({ ok: true }); });
// Only the browser makers' own push servers are accepted, so our server can never be made to call an address of an attacker's choice.
const PUSH = /^https:\/\/(fcm\.googleapis\.com|updates\.push\.services\.mozilla\.com|web\.push\.apple\.com|[a-z0-9-]+\.notify\.windows\.com)\/[\w\-./:?=&%~]+$/;
social.post('/push', need(), limit('push', 20, 3600), async (req, res) => {
  const b = z.object({ endpoint: z.string().max(1000).regex(PUSH, 'This browser is not supported.'), keys: z.object({ p256dh: z.string().regex(/^[\w-]{80,100}=*$/), auth: z.string().regex(/^[\w-]{16,32}=*$/) }) }).parse(req.body);
  await q('INSERT INTO push_subs VALUES($1,$2,$3,$4) ON CONFLICT(endpoint) DO UPDATE SET user_id=$2,p256dh=$3,auth=$4', [b.endpoint, req.user.id, b.keys.p256dh, b.keys.auth]); res.json({ ok: true });
});
social.post('/push/off', need(), async (req, res) => { await q('DELETE FROM push_subs WHERE user_id=$1 AND endpoint=$2', [req.user.id, z.string().max(1000).parse(req.body?.endpoint)]); res.json({ ok: true }); });
// Settings
social.post('/settings/profile', need(), limit('prof', 20, 3600), async (req, res) => {
  const b = z.object({ name: z.string().trim().min(2).max(40).regex(/^[\p{L}\p{M}\p{N} .'’-]+$/u, 'Use letters and numbers in your name.'), handle: z.string().trim().toLowerCase().regex(/^[a-z0-9_]{3,24}$/, 'Use 3 to 24 small letters, numbers or _ in your handle.'), bio: z.string().max(200).transform(cleanText), town: z.string().max(60).transform(cleanText) }).parse(req.body);
  if (/^(livecrest|admin|support|official|help)/.test(b.handle) && req.user.role !== 'admin') throw new Bad(409, 'That handle is taken.');
  try { await q('UPDATE users SET name=$2,handle=$3,bio=$4,town=$5 WHERE id=$1', [req.user.id, b.name, b.handle, b.bio, b.town]); } catch (e) { if (e.code === '23505') throw new Bad(409, 'That handle is taken.'); throw e; } res.json({ ok: true });
});
social.post('/settings/photo', need(), limit('pphoto', 20, 3600), express.json({ limit: '900kb' }), async (req, res) => {
  const p = z.string().max(820000).regex(/^[A-Za-z0-9+/]+=*$/).nullable().parse(req.body?.photo), b = p && cleanJpeg(Buffer.from(p, 'base64')); if (p && (!b || b.length > 409600)) throw new Bad(400, 'Use a JPEG photo under 400 KB.'); await q('UPDATE users SET photo=$2 WHERE id=$1', [req.user.id, b]); res.json({ ok: true });
});
social.post('/settings/prefs', need(), async (req, res) => { const b = z.object(Object.fromEntries(KINDS.map(k => [k, z.boolean()]))).parse(req.body); await q('UPDATE users SET prefs=$2 WHERE id=$1', [req.user.id, JSON.stringify(b)]); res.json({ ok: true }); });
social.post('/settings/password', need(), limit('newpass', 8, 900), async (req, res) => {
  const b = z.object({ old: z.string().max(128), pass: z.string() }).parse(req.body); strongPass(b.pass); if (!await checkPass(b.old, req.user.pass)) throw new Bad(401, 'Your current password is wrong.');
  await q('UPDATE users SET pass=$2 WHERE id=$1', [req.user.id, await hashPass(b.pass)]); await q('DELETE FROM sessions WHERE user_id=$1 AND hash<>$2', [req.user.id, req.user.session]); await audit(req, 'password_changed'); await notify([req.user.id], 'tickets', 'Your password was changed and your other devices were signed out.', 'me-settings'); res.json({ ok: true });
});
social.get('/settings/devices', need(), async (req, res) => res.json({ devices: await q('SELECT id,agent,ip,seen_at,hash=$2 AS here FROM sessions WHERE user_id=$1 AND expires_at>now() ORDER BY here DESC,seen_at DESC LIMIT 30', [req.user.id, req.user.session]) }));
social.post('/settings/devices/out', need(), async (req, res) => { await q('DELETE FROM sessions WHERE id=$1 AND user_id=$2', [z.uuid().parse(req.body?.id), req.user.id]); res.json({ ok: true }); });
social.get('/settings/export', need(), limit('export', 5, 3600), async (req, res) => {
  const id = req.user.id, g = s => q(s, [id]);
  res.json({ account: (await g('SELECT name,email,handle,bio,town,role,prefs,created_at FROM users WHERE id=$1'))[0], orders: await g('SELECT id,tier,amount,status,created_at,paid_at FROM orders WHERE user_id=$1'), tickets: await g('SELECT e.title,e.starts_at,t.tier FROM tickets t JOIN events e ON e.id=t.event_id WHERE t.user_id=$1'), posts: await g('SELECT body,created_at FROM posts WHERE user_id=$1'), comments: await g('SELECT body,created_at FROM comments WHERE user_id=$1'), messages: await g('SELECT body,created_at FROM messages WHERE user_id=$1'), follows: await g('SELECT u.handle FROM follows f JOIN users u ON u.id=f.target_id WHERE f.user_id=$1'), demos: await g('SELECT stage_name,kind,genre,town,province,demo_url,status,total,created_at FROM applications WHERE user_id=$1') });
});
social.post('/settings/delete', need(), limit('delacc', 5, 3600), async (req, res) => {
  const id = req.user.id; if (req.user.role === 'admin') throw new Bad(409, 'An admin account cannot be deleted here.'); if (!await checkPass(z.string().max(128).parse(req.body?.pass), req.user.pass)) throw new Bad(401, 'Password is wrong.');
  if (await one(`SELECT 1 FROM events WHERE dj_id=$1 AND status IN('draft','onsale','live')`, [id])) throw new Bad(409, 'You still have shows booked. Ask the team to move or cancel them first.');
  // Payment records must be kept by law, so they stay without a name. Everything personal is erased.
  await inTx(async t => { for (const x of ['posts', 'comments', 'likes', 'follows', 'blocks', 'notices', 'push_subs', 'voices', 'sessions', 'mail_tokens', 'applications', 'reports']) await t(`DELETE FROM ${x} WHERE user_id=$1`, [id]); await t('DELETE FROM follows WHERE target_id=$1', [id]); await t(`UPDATE messages SET name='Former member',body='' WHERE user_id=$1`, [id]); await t('UPDATE tickets SET revoked=true WHERE user_id=$1', [id]);
    await t(`UPDATE users SET email='deleted-'||id,name='Former member',pass=$2,handle=NULL,bio='',town='',photo=NULL,prefs='{}',totp=NULL,totp_on=false,banned=true,role='fan' WHERE id=$1`, [id, token()]); });
  clearCookie(res); res.json({ ok: true });
});
