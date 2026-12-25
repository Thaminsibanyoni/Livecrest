import express, { Router } from 'express';
import { z } from 'zod';
import { one, q } from './db.js';
import { cfg } from './config.js';
import { stream } from './integrations.js';
import { cleanText } from './live.js';
import { admins, fansOf, notify } from './notify.js';
import { clipReady } from './shows.js';
import { Bad, audit, limit, need, uuid } from './security.js';
// The feed: performers and the team post; everyone signed in can like, comment and report.
export const feed = Router();
const COLS = `p.id,p.author,p.body,p.event_id,p.created_at,(p.photo IS NOT NULL) AS photo,p.clip_uid,p.user_id=$1 AS mine,u.handle,(u.photo IS NOT NULL) AS face,u.role,
   (SELECT count(*)::int FROM likes WHERE post_id=p.id) AS likes,(SELECT count(*)::int FROM comments WHERE post_id=p.id) AS comments,
   EXISTS(SELECT 1 FROM likes WHERE post_id=p.id AND user_id=$1) AS liked,EXISTS(SELECT 1 FROM follows WHERE target_id=p.user_id AND user_id=$1) AS following`;
const SEE = `NOT p.hidden AND p.ready AND NOT u.banned AND NOT EXISTS(SELECT 1 FROM blocks b WHERE (b.user_id=$1 AND b.target_id=p.user_id) OR (b.user_id=p.user_id AND b.target_id=$1))`;
export const dress = ps => ps.map(({ clip_uid, ...p }) => { if (!clip_uid) return p; const s = stream.ready() ? stream.sign(clip_uid, 21600) : null; return { ...p, clip: s && s + '/iframe?loop=true&autoplay=true&muted=true&controls=true&letterboxColor=transparent', still: s && s + '/thumbnails/thumbnail.jpg?height=640' }; });
export const listPosts = (me, where, args = [], n = 20) => q(`SELECT ${COLS} FROM posts p JOIN users u ON u.id=p.user_id WHERE ${SEE} AND ${where} ORDER BY p.created_at DESC LIMIT ${n}`, [me, ...args]).then(dress);
feed.get('/feed', async (req, res) => {
  const b = z.object({ before: z.iso.datetime({ offset: true }).optional(), tab: z.enum(['', 'following', 'clips']).default('') }).parse(req.query), me = req.user?.id || null;
  const more = { '': 'true', following: '(p.user_id=$1 OR EXISTS(SELECT 1 FROM follows WHERE target_id=p.user_id AND user_id=$1))', clips: 'p.clip_uid IS NOT NULL' }[b.tab];
  res.json({ posts: await listPosts(me, `p.created_at<$2 AND ${more}`, [b.before || new Date(Date.now() + 1000)]) });
});
feed.get('/feed/:id/one', async (req, res) => { const [p] = await listPosts(req.user?.id || null, 'p.id=$2', [z.uuid().parse(req.params.id)]); if (!p) throw new Bad(404, 'That post is gone.'); res.json({ post: p }); });
// Clips go straight from the phone to the video service with a one-time link, so our own keys never leave the server.
feed.post('/feed/clip', need('dj', 'admin'), limit('clip', 10, 3600), async (req, res) => {
  const body = cleanText(z.string().max(600).parse(req.body?.body ?? '')); if (!cfg.cf.token || !stream.ready()) throw new Bad(503, 'Clips open when live video is switched on.'); const id = uuid(), u = await stream.upload(req.user.id);
  await q('INSERT INTO posts(id,user_id,author,body,clip_uid,ready) VALUES($1,$2,$3,$4,$5,false)', [id, req.user.id, await stageName(req.user), body, u.uid]); res.json({ id, upload: u.uploadURL });
});
feed.get('/feed/clip/:id', need(), limit('clipok', 60, 60), async (req, res) => { const p = await one('SELECT * FROM posts WHERE id=$1 AND user_id=$2 AND clip_uid IS NOT NULL', [z.uuid().parse(req.params.id), req.user.id]); if (!p) throw new Bad(404, 'That clip is gone.'); res.json({ ready: p.ready || await clipReady(p) }); });
const stageName = async u => (await one(`SELECT stage_name FROM applications WHERE user_id=$1 AND status='approved' LIMIT 1`, [u.id]))?.stage_name || u.name;
const live = async id => { const p = await one('SELECT * FROM posts WHERE id=$1 AND NOT hidden', [z.uuid().parse(id)]); if (!p) throw new Bad(404, 'That post is gone.'); return p; };
feed.get('/feed/:id/photo', async (req, res) => {
  const p = await live(req.params.id); if (!p.photo) throw new Bad(404, 'No photo.');
  res.set({ 'Content-Type': 'image/jpeg', 'X-Content-Type-Options': 'nosniff', 'Content-Security-Policy': "default-src 'none'; sandbox", 'Cache-Control': 'public, max-age=86400' }).send(Buffer.from(p.photo));
});
// Photos: only real JPEGs up to 600 KB. Anything after the end of the picture or in its metadata (GPS location included) is removed.
export function cleanJpeg(b) {
  if (b.length < 100 || b[0] !== 0xff || b[1] !== 0xd8) return null;
  const out = [b.subarray(0, 2)]; let i = 2, size = false;
  while (i + 4 <= b.length) {
    if (b[i] !== 0xff) return null; const m = b[i + 1], n = b.readUInt16BE(i + 2); if (n < 2 || i + 2 + n > b.length) return null;
    if (m === 0xda) { const end = b.lastIndexOf(Buffer.from([0xff, 0xd9])); if (!size || end < i) return null; out.push(b.subarray(i, end + 2)); return Buffer.concat(out); }
    if (m >= 0xc0 && m <= 0xc2) { const h = b.readUInt16BE(i + 5), w = b.readUInt16BE(i + 7); if (!h || !w || h > 4096 || w > 4096) return null; size = true; }
    if (!(m >= 0xe1 && m <= 0xef) && m !== 0xfe) out.push(b.subarray(i, i + 2 + n)); i += 2 + n;
  }
  return null;
}
feed.post('/feed', need('dj', 'admin'), limit('post', 20, 3600), express.json({ limit: '900kb' }), async (req, res) => {
  const b = z.object({ body: z.string().max(600), photo: z.string().max(820000).regex(/^[A-Za-z0-9+/]+=*$/).nullish(), event: z.uuid().nullish() }).parse(req.body), body = cleanText(b.body); let photo = null;
  if (b.photo) { photo = cleanJpeg(Buffer.from(b.photo, 'base64')); if (!photo || photo.length > 614400) throw new Bad(400, 'Use a JPEG photo under 600 KB.'); }
  if (!body && !photo) throw new Bad(400, 'Write something or add a photo.');
  if (b.event && !await one('SELECT 1 FROM events WHERE id=$1 AND ($2 OR dj_id=$3)', [b.event, req.user.role === 'admin', req.user.id])) throw new Bad(400, 'Choose one of your own shows.');
  const id = uuid(), name = await stageName(req.user);
  await q('INSERT INTO posts(id,user_id,author,body,photo,event_id) VALUES($1,$2,$3,$4,$5,$6)', [id, req.user.id, name, body, photo, b.event || null]); res.json({ id }); notify(await fansOf(req.user.id), 'posts', `${name}: ${body || 'new photo'}`, 'post-' + id, { actor: req.user.handle, once: 'post' + id }).catch(() => {});
});
feed.post('/feed/:id/like', need(), limit('like', 120, 60), async (req, res) => {
  const p = await live(req.params.id), on = z.boolean().parse(req.body?.on);
  await q(on ? 'INSERT INTO likes VALUES($1,$2) ON CONFLICT DO NOTHING' : 'DELETE FROM likes WHERE post_id=$1 AND user_id=$2', [p.id, req.user.id]);
  if (on && p.user_id !== req.user.id) await notify([p.user_id], 'activity', `${req.user.name} liked your post.`, 'post-' + p.id, { actor: req.user.handle, once: `like${p.id}${req.user.id}` });
  res.json({ likes: (await one('SELECT count(*)::int n FROM likes WHERE post_id=$1', [p.id])).n });
});
feed.get('/feed/:id/comments', async (req, res) => { const p = await live(req.params.id); res.json({ comments: (await q('SELECT c.id,c.name,c.body,c.created_at,c.user_id=$2 AS mine,u.handle FROM comments c JOIN users u ON u.id=c.user_id WHERE post_id=$1 AND NOT u.banned AND NOT EXISTS(SELECT 1 FROM blocks b WHERE b.user_id=$2 AND b.target_id=c.user_id) ORDER BY c.created_at DESC LIMIT 100', [p.id, req.user?.id || null])).reverse() }); });
feed.post('/feed/:id/comments', need(), limit('comment', 12, 60), async (req, res) => {
  const p = await live(req.params.id), body = cleanText(z.string().max(300).parse(req.body?.body)); if (!body) throw new Bad(400, 'Write a comment first.');
  if (/https?:|www\./i.test(body)) throw new Bad(400, 'Links are not allowed in comments.');
  if (await one('SELECT 1 FROM blocks WHERE user_id=$1 AND target_id=$2', [p.user_id, req.user.id])) throw new Bad(403, 'You cannot comment on this post.');
  const id = uuid(); await q('INSERT INTO comments(id,post_id,user_id,name,body) VALUES($1,$2,$3,$4,$5)', [id, p.id, req.user.id, req.user.name, body]); res.json({ comment: { id, name: req.user.name, handle: req.user.handle, body, mine: true } }); if (p.user_id !== req.user.id) notify([p.user_id], 'activity', `${req.user.name}: ${body}`, 'post-' + p.id, { actor: req.user.handle, once: 'comment' + id }).catch(() => {});
});
feed.post('/feed/:id/report', need(), limit('report', 20, 3600), async (req, res) => { const p = await live(req.params.id); await q('INSERT INTO reports VALUES($1,$2) ON CONFLICT DO NOTHING', [p.id, req.user.id]); await notify(await admins(), 'team', `A post by ${p.author} was reported.`, 'control-reports', { once: 'report' + p.id }); res.json({ ok: true }); });
feed.post('/feed/:id/remove', need(), async (req, res) => {
  const p = await live(req.params.id), boss = req.user.role === 'admin' && req.user.mfa; if (p.user_id !== req.user.id && !boss) throw new Bad(403, 'You can only remove your own posts.');
  await q('UPDATE posts SET hidden=true WHERE id=$1', [p.id]); await audit(req, 'post_removed', { id: p.id }); res.json({ ok: true });
});
feed.post('/comments/:id/remove', need(), async (req, res) => {
  const c = await one('SELECT c.*,p.user_id AS owner FROM comments c JOIN posts p ON p.id=c.post_id WHERE c.id=$1', [z.uuid().parse(req.params.id)]); if (!c) throw new Bad(404, 'That comment is gone.');
  if (![c.user_id, c.owner].includes(req.user.id) && !(req.user.role === 'admin' && req.user.mfa)) throw new Bad(403, 'You cannot remove this comment.');
  await q('DELETE FROM comments WHERE id=$1', [c.id]); res.json({ ok: true });
});
