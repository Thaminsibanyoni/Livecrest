import crypto from 'node:crypto';
import express, { Router } from 'express';
import { WebSocketServer } from 'ws';
import { z } from 'zod';
import { cfg } from './config.js';
import { one, q } from './db.js';
import { sockets } from './notify.js';
import { ensureStream, onOver, setStatus } from './shows.js';
import { check, issue } from './audio.js';
import { stream } from './integrations.js';
import { Bad, allow, audit, limit, need, open, readCookie, sha, token, userOf, uuid } from './security.js';
export const live = Router();
const staff = (u, e) => (u.role === 'admin' && u.mfa) || (!!e.dj_id && e.dj_id === u.id);
async function pass(u, id) {
  if (!z.uuid().safeParse(id).success) return null;
  const e = await one('SELECT * FROM events WHERE id=$1', [id]); if (!e) return null;
  const t = await one('SELECT * FROM tickets WHERE user_id=$1 AND event_id=$2 AND NOT revoked', [u.id, id]);
  const s = staff(u, e); return s || t ? { e, t, staff: s, vip: s || t.tier === 'vip' } : null;
}
// VIP watches the performer. Standard listens. The server decides, so the video link is never sent to a standard ticket.
// One ticket, one place: the seat belongs to one signed-in device, refreshed every 30 seconds.
live.post('/watch', need(), limit('watch', 40, 60), async (req, res) => {
  const b = z.object({ event: z.uuid(), take: z.boolean().optional(), play: z.boolean().optional(), audio: z.boolean().optional() }).parse(req.body);
  const p = await pass(req.user, b.event); if (!p) throw new Bad(403, 'You need a ticket for this show.');
  if (!p.staff) {
    const r = await q(`UPDATE tickets SET seat_session=$2,seat_until=now()+interval '75 seconds' WHERE id=$1 AND (seat_session=$2 OR seat_session IS NULL OR seat_until<now() OR $3::boolean) RETURNING id`, [p.t.id, req.user.session, !!b.take]);
    if (!r.length) throw new Bad(409, 'This ticket is in use on another device.');
  }
  const on = p.e.status === 'live' && !!p.e.stream_uid && stream.ready(), play = on && b.play !== false, sound = !p.staff && (!p.vip || b.audio);
  const tv = !!p.t && !!await one('SELECT 1 FROM tv_links l JOIN tickets t ON t.id=l.ticket_id WHERE t.id=$1 AND l.play_key=t.play_key AND l.expires_at>now()', [p.t.id]);
  if (play && p.t && p.vip && !b.audio) await q('UPDATE tickets SET play_key=NULL WHERE id=$1', [p.t.id]); // watching here ends the TV
  res.json({ status: p.e.status, lost: p.e.lost_at, back: p.e.back_part, tier: p.staff ? 'staff' : p.t.tier, vip: p.vip, live: on, tv, src: play && p.vip && !b.audio ? stream.url(p.e.stream_uid) : null, audio: play && sound ? (await issue(p.t.id)).url : null });
});
// Connect a TV: the TV shows a code, the ticket holder types it on their phone. The TV never needs a password.
live.post('/tv/new', limit('tvnew', 60, 600), async (_req, res) => {
  await q('DELETE FROM tv_links WHERE expires_at<now()'); const secret = token(), A = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789'; let code;
  for (let i = 0; i < 5; i++) { code = [...crypto.randomBytes(6)].map(b => A[b % A.length]).join(''); if ((await q(`INSERT INTO tv_links(code,secret,expires_at) VALUES($1,$2,now()+interval '10 minutes') ON CONFLICT DO NOTHING RETURNING code`, [code, sha(secret)])).length) break; }
  res.json({ code, secret });
});
live.post('/tv/link', need(), limit('tvlink', 10, 600), async (req, res) => {
  const b = z.object({ event: z.uuid(), code: z.string().trim().toUpperCase().regex(/^[A-Z2-9]{6}$/, 'The code has 6 letters and numbers.') }).parse(req.body), p = await pass(req.user, b.event); if (!p?.t) throw new Bad(403, 'You need a ticket for this show.');
  const [l] = await q(`UPDATE tv_links SET ticket_id=$2,expires_at=$3 WHERE code=$1 AND ticket_id IS NULL AND expires_at>now() RETURNING code`, [b.code, p.t.id, new Date(+new Date(p.e.ends_at) + 36e5)]); if (!l) throw new Bad(404, 'That code is wrong or too old. Check the TV.');
  await q('UPDATE tv_links SET play_key=$2 WHERE code=$1', [b.code, (await issue(p.t.id)).hash]); await audit(req, 'tv_connected', { event: b.event }); res.json({ ok: true });
});
live.post('/tv/poll', limit('tvpoll', 6000, 60), async (req, res) => {
  const b = z.object({ secret: z.string().max(100), start: z.boolean().optional() }).parse(req.body), l = await one('SELECT * FROM tv_links WHERE secret=$1 AND expires_at>now()', [sha(b.secret)]);
  if (!l) throw new Bad(410, 'This code has ended.'); if (!l.ticket_id) return res.json({ linked: false });
  const t = await one(`SELECT t.*,e.title,e.dj_name,e.genre,e.bpm,e.starts_at,e.status,e.stream_uid,e.lost_at,e.id AS event FROM tickets t JOIN events e ON e.id=t.event_id JOIN users u ON u.id=t.user_id WHERE t.id=$1 AND NOT t.revoked AND NOT u.banned`, [l.ticket_id]);
  if (!t || t.play_key !== l.play_key) return res.json({ linked: true, moved: true });
  const on = t.status === 'live' && !!t.stream_uid && stream.ready(), out = { linked: true, title: t.title, dj_name: t.dj_name, genre: t.genre, bpm: t.bpm, starts_at: t.starts_at, status: t.status, live: on, lost: !!t.lost_at, vip: t.tier === 'vip', src: null, audio: null, air: (a => a && a.end > Date.now() ? { id: a.id, name: a.name } : null)(airing.get(t.event)) };
  if (on && b.start && !t.lost_at) { if (out.vip) out.src = stream.url(t.stream_uid); else { const k = await issue(t.id); await q('UPDATE tv_links SET play_key=$2 WHERE code=$1', [l.code, k.hash]); out.audio = k.url; } }
  res.json(out);
});
live.get('/studio', need('dj', 'admin'), async (req, res) => res.json({ djShare: cfg.djShare, events: await q(`SELECT id,title,starts_at,status,coalesce(dj_share,$2::real) AS share,cap_std,cap_vip,(stream_secret IS NOT NULL) AS has_key,
 (SELECT count(*)::int FROM tickets WHERE event_id=events.id AND NOT revoked) AS sold,(SELECT count(*)::int FROM tickets WHERE event_id=events.id AND NOT revoked AND tier='vip') AS vip,ends_at,genre,series_name,(paid_out_at IS NOT NULL) AS paid_out,
 (SELECT coalesce(sum(s.share),0)::int FROM seats s JOIN orders o ON o.id=s.order_id WHERE s.event_id=events.id AND o.status='paid')-(SELECT coalesce(sum(r.amount),0)::int FROM refunds r JOIN orders o ON o.id=r.order_id WHERE r.event_id=events.id AND o.status='paid') AS gross,lost_at,link_visits,(SELECT count(*)::int FROM songs WHERE event_id=events.id) AS songs,
 (SELECT count(*)::int FROM seats s JOIN orders o ON o.id=s.order_id WHERE s.event_id=events.id AND o.status='paid' AND o.via) AS link_sold,(SELECT coalesce(sum(s.share),0)::int FROM seats s JOIN orders o ON o.id=s.order_id WHERE s.event_id=events.id AND o.status='paid' AND o.via) AS link_money FROM events WHERE dj_id=$1 ORDER BY starts_at LIMIT 200`, [req.user.id, cfg.djShare]).then(x => x.map(e => ({ ...e, watching: watching(e.id) }))), profile: await one(`SELECT stage_name,kind,genre,town,province,total FROM applications WHERE user_id=$1 AND status='approved' ORDER BY created_at DESC LIMIT 1`, [req.user.id]) || null, posts: await q(`SELECT p.id,p.body,p.created_at,(p.photo IS NOT NULL) AS photo,(SELECT count(*)::int FROM likes WHERE post_id=p.id) AS likes,(SELECT count(*)::int FROM comments WHERE post_id=p.id) AS comments FROM posts p WHERE user_id=$1 AND NOT hidden ORDER BY created_at DESC LIMIT 20`, [req.user.id]) }));
live.post('/studio/key', need('dj', 'admin'), limit('key', 10, 600), async (req, res) => {
  let e = await one(`SELECT * FROM events WHERE id=$1 AND dj_id=$2 AND status IN('onsale','live')`, [z.uuid().parse(req.body?.event), req.user.id]);
  if (!e) throw new Bad(404, 'That is not one of your open shows.'); if (!e.stream_secret) e = await ensureStream(e);
  await audit(req, 'stream_key_viewed', { event: e.id }); res.json(JSON.parse(open(e.stream_secret)));
});
live.post('/studio/live', need('dj', 'admin'), async (req, res) => {
  const b = z.object({ event: z.uuid(), on: z.boolean(), force: z.boolean().optional() }).parse(req.body);
  if (b.on && !b.force) { const e = await one('SELECT stream_uid FROM events WHERE id=$1 AND dj_id=$2', [b.event, req.user.id]); if (cfg.cf.token && !(e?.stream_uid && await stream.signal(e.stream_uid))) throw new Bad(409, 'We are not getting your stream yet. Press Start Streaming in OBS and wait 20 seconds.'); }
  await setStatus(b.event, b.on ? 'live' : 'ended', req.user.id); await audit(req, b.on ? 'go_live' : 'end_show', { event: b.event }); res.json({ ok: true });
});
const sig = new Map();
live.get('/studio/signal/:event', need('dj', 'admin'), limit('signal', 60, 60), async (req, res) => {
  const e = await one('SELECT id,stream_uid,lost_at FROM events WHERE id=$1 AND dj_id=$2', [z.uuid().parse(req.params.event), req.user.id]); if (!e) throw new Bad(404, 'That is not one of your shows.'); let s = sig.get(e.id);
  if (!s || s.end < Date.now()) { s = { on: !!(cfg.cf.token && e.stream_uid) && await stream.signal(e.stream_uid).catch(() => false), end: Date.now() + 5000 }; sig.set(e.id, s); if (sig.size > 500) sig.clear(); } res.json({ ready: !!cfg.cf.token, signal: s.on, lost: !!e.lost_at });
});
live.post('/studio/sound', need('dj', 'admin'), limit('sound', 60, 600), async (req, res) => {
  const e = await one(`SELECT id,stream_uid FROM events WHERE id=$1 AND (dj_id=$2 OR $3) AND status<>'ended'`, [z.uuid().parse(req.body?.event), req.user.id, req.user.role === 'admin' && req.user.mfa]); if (!e) throw new Bad(404, 'That is not one of your shows.'); res.json(await check(e.stream_uid ? e : await ensureStream(await one('SELECT * FROM events WHERE id=$1', [e.id]))));
});
// Voice messages: VIP to performer, deleted after a day. Only the performer and admins can hear them, unless the sender
// agreed to go on air and the performer then plays the message to everyone in the show.
const KIND = b => b.length < 200 ? null : b.readUInt32BE(0) === 0x1a45dfa3 ? 'audio/webm' : b.subarray(0, 4).toString('latin1') === 'OggS' ? 'audio/ogg' : b.subarray(4, 8).toString('latin1') === 'ftyp' ? 'audio/mp4' : null;
live.post('/voice/:event', need(), limit('voice', 4, 60), async (req, res, next) => { const p = await pass(req.user, req.params.event); if (!p?.vip) throw new Bad(403, 'Voice messages are for VIP tickets.'); if (await one('SELECT 1 FROM mutes WHERE event_id=$1 AND user_id=$2', [p.e.id, req.user.id])) throw new Bad(403, 'You are muted for this show.'); req.show = p; next(); }, express.raw({ type: () => true, limit: '700kb' }), async (req, res) => {
  const kind = Buffer.isBuffer(req.body) && KIND(req.body); if (!kind) throw new Bad(400, 'That recording could not be read.'); const id = uuid();
  await q('INSERT INTO voices(id,event_id,user_id,name,kind,sound,may_air) VALUES($1,$2,$3,$4,$5,$6,$7)', [id, req.show.e.id, req.user.id, req.user.name, kind, req.body, req.query.air === '1']);
  const m = JSON.stringify({ t: 'voice', id, name: req.user.name, air: req.query.air === '1' }); for (const c of rooms.get(req.show.e.id) || []) if (c.staff && c.readyState === 1) c.send(m); res.json({ ok: true });
});
const sendVoice = (res, v) => res.set({ 'Content-Type': v.kind, 'X-Content-Type-Options': 'nosniff', 'Content-Security-Policy': "default-src 'none'; sandbox", 'Cache-Control': 'private, no-store' }).send(Buffer.from(v.sound));
const voiceOf = id => one(`SELECT v.id,v.name,v.event_id,v.user_id,v.may_air,v.kind,v.sound,e.dj_id,e.status,(v.aired_at>now()-interval '2 minutes') AS fresh,(v.aired_at IS NOT NULL) AS aired FROM voices v JOIN events e ON e.id=v.event_id WHERE v.id=$1`, [z.uuid().parse(id)]);
live.get('/voice/:id/sound', need(), limit('hear', 120, 60), async (req, res) => {
  const v = await voiceOf(req.params.id); if (!v || !(staff(req.user, v) || v.fresh && await pass(req.user, v.event_id))) throw new Bad(404, 'That message is gone.'); sendVoice(res, v);
});
live.post('/tv/voice', limit('tvvoice', 600, 60), async (req, res) => {
  const b = z.object({ secret: z.string().max(100), id: z.uuid() }).parse(req.body), v = await voiceOf(b.id), l = v?.fresh && await one('SELECT 1 FROM tv_links l JOIN tickets t ON t.id=l.ticket_id WHERE l.secret=$1 AND l.expires_at>now() AND t.play_key=l.play_key AND NOT t.revoked AND t.event_id=$2', [sha(b.secret), v.event_id]); if (!l) throw new Bad(404, 'That message is gone.'); sendVoice(res, v);
});
// Fan on air: the message goes to every screen and speaker in the show at the same moment, and the music goes down under it.
const airing = new Map();
live.post('/studio/air', need('dj', 'admin'), limit('air', 20, 60), async (req, res) => {
  const v = await voiceOf(req.body?.voice); if (!v || !staff(req.user, v)) throw new Bad(404, 'That message is gone.'); if (v.status !== 'live') throw new Bad(409, 'You can do this while the show is live.'); if (!v.may_air) throw new Bad(403, 'This fan did not agree to be played to everyone.');
  if (await one('SELECT 1 FROM users u WHERE u.id=$1 AND (u.banned OR EXISTS(SELECT 1 FROM mutes WHERE event_id=$2 AND user_id=u.id))', [v.user_id, v.event_id])) throw new Bad(403, 'This person is muted.'); if (airing.get(v.event_id)?.end > Date.now()) throw new Bad(409, 'Another fan is on air. Wait a moment.');
  airing.set(v.event_id, { id: v.id, name: v.name, end: Date.now() + 22000 }); if (!(await q('UPDATE voices SET aired_at=now() WHERE id=$1 AND aired_at IS NULL RETURNING id', [v.id])).length) { airing.delete(v.event_id); throw new Bad(409, 'This message was played already.'); }
  cast(v.event_id, { t: 'air', id: v.id, name: v.name }); await audit(req, 'fan_on_air', { event: v.event_id, voice: v.id }); res.json({ ok: true });
});
export const tidy = () => q(`DELETE FROM voices WHERE created_at<now()-interval '1 day'`);

const rooms = new Map();
export const cast = (id, m) => { const s = JSON.stringify(m); for (const c of rooms.get(id) || []) if (c.readyState === 1 && c.bufferedAmount < 1e6) c.send(s); };
export const watching = id => new Set([...rooms.get(id) || []].map(c => c.uid)).size;
const hearts = new Map(), stale = new Set(), count = id => stale.add(id);
onOver((id, part) => { airing.delete(id); cast(id, { t: 'over', part }); });
setInterval(() => { for (const id of stale) cast(id, { t: 'count', n: watching(id) }); stale.clear(); for (const [id, n] of hearts) cast(id, { t: 'hearts', n }); hearts.clear(); }, 1000).unref();
export const cleanText = s => s.normalize('NFC').replace(/[\u0000-\u001f\u007f-\u009f\u200b-\u200f\u202a-\u202e\u2060-\u2069\ufeff]/g, ' ').replace(/\s+/g, ' ').trim();
const Msg = z.discriminatedUnion('t', [z.object({ t: z.literal('say'), body: z.string().max(280) }), z.object({ t: z.literal('heart') }), z.object({ t: z.literal('del'), id: z.uuid() }), z.object({ t: z.literal('mute'), id: z.uuid() })]);
export function attachChat(server, trust) {
  const wss = new WebSocketServer({ noServer: true, maxPayload: 4096, perMessageDeflate: false });
  const shut = (s, c) => s.end(`HTTP/1.1 ${c} Closed\r\nConnection: close\r\n\r\n`);
  server.on('upgrade', async (req, sock, head) => {
    sock.on('error', () => {});
    try {
      const u = new URL(req.url, 'http://x'), ip = trust ? String(req.headers['x-forwarded-for'] || '').split(',').at(-trust)?.trim() : req.socket.remoteAddress;
      if (u.pathname === '/notify' && req.headers.origin === cfg.origin) {
        if (!allow('ws' + ip, 600, 60)) return shut(sock, 429); const m = await userOf(req); if (!m || (sockets.get(m.id)?.size || 0) >= 6) return shut(sock, m ? 429 : 401);
        return wss.handleUpgrade(req, sock, head, ws => { if (!sockets.has(m.id)) sockets.set(m.id, new Set()); sockets.get(m.id).add(ws); ws.alive = true; ws.on('pong', () => ws.alive = true); ws.on('error', () => {}); ws.on('message', () => ws.close()); ws.on('close', () => { sockets.get(m.id)?.delete(ws); if (!sockets.get(m.id)?.size) sockets.delete(m.id); }); });
      }
      if (u.pathname !== '/chat' || req.headers.origin !== cfg.origin) return shut(sock, 403);
      if (!allow('ws' + ip, 600, 60) || !allow('wsu' + sha(readCookie(req) || ''), 20, 60)) return shut(sock, 429);
      const user = await userOf(req); if (!user) return shut(sock, 401);
      const p = await pass(user, u.searchParams.get('event')); if (!p) return shut(sock, 403);
      if ([...rooms.get(p.e.id) || []].filter(c => c.uid === user.id).length >= 3) return shut(sock, 429);
      wss.handleUpgrade(req, sock, head, ws => join(ws, req, user, p));
    } catch (e) { console.error('chat', e.message); shut(sock, 500); }
  });
  function join(ws, req, user, p) {
    const id = p.e.id; ws.uid = user.id; ws.staff = p.staff; ws.alive = true;
    if (!rooms.has(id)) rooms.set(id, new Set()); rooms.get(id).add(ws);
    ws.on('pong', () => ws.alive = true); ws.on('error', () => {});
    ws.on('close', () => { rooms.get(id)?.delete(ws); if (!rooms.get(id)?.size) rooms.delete(id); else count(id); });
    // Access is checked on every message and every two minutes: a refund, ban or sign-out closes the chat.
    ws.recheck = async () => { const u = await userOf(req); if (!u || !await pass(u, id)) ws.close(4003, 'access ended'); };
    ws.on('message', async raw => {
      const say = m => ws.readyState === 1 && ws.send(JSON.stringify({ t: 'note', m }));
      try {
        const r = Msg.safeParse(JSON.parse(raw)); if (!r.success) return say('That message could not be sent.'); const m = r.data;
        if (m.t === 'heart') { if (allow('heart' + user.id, 40, 10)) hearts.set(id, (hearts.get(id) || 0) + 1); return; }
        if (!allow('msg' + user.id, 5, 10)) return say('Slow down a little.');
        const u = await userOf(req), now = u && await pass(u, id); if (!now) return ws.close(4003, 'access ended'); if (!now.vip) return say('Comments are for VIP tickets.');
        if (m.t === 'say') {
          const body = cleanText(m.body); if (!body) return;
          if (!now.staff && /https?:|www\.|\b[\w-]+\.(com|co|za|net|org|ly|me|io|link|xyz)\b/i.test(body)) return say('Links are not allowed in VIP.');
          if (await one('SELECT 1 FROM mutes WHERE event_id=$1 AND user_id=$2', [id, u.id])) return say('You are muted for this show.');
          const x = { id: uuid(), name: u.name, dj: now.e.dj_id === u.id, h: u.handle, body };
          await q('INSERT INTO messages(id,event_id,user_id,name,dj,body) VALUES($1,$2,$3,$4,$5,$6)', [x.id, id, u.id, x.name, x.dj, body]); cast(id, { t: 'msg', ...x });
        } else {
          if (!now.staff) return say('Only the DJ can do that.');
          const x = await one('SELECT user_id FROM messages WHERE id=$1 AND event_id=$2', [m.id, id]); if (!x) return;
          if (m.t === 'mute') await q('INSERT INTO mutes VALUES($1,$2) ON CONFLICT DO NOTHING', [id, x.user_id]);
          await q('DELETE FROM messages WHERE id=$1', [m.id]); await audit({ user: u, ip: null }, 'chat_' + m.t, { event: id, target: x.user_id }); cast(id, { t: 'del', id: m.id });
        }
      } catch (e) { if (!(e instanceof SyntaxError)) console.error('chat', e.message); say('That message could not be sent.'); }
    });
    q('SELECT m.id,m.name,m.dj,m.body,u.handle AS h FROM messages m JOIN users u ON u.id=m.user_id WHERE event_id=$1 ORDER BY m.created_at DESC LIMIT 60', [id]).then(h => { ws.readyState === 1 && ws.send(JSON.stringify({ t: 'hello', staff: p.staff, vip: p.vip, history: h.reverse() })); count(id); if (p.staff) return q('SELECT id,name,may_air AS air FROM voices WHERE event_id=$1 AND aired_at IS NULL ORDER BY created_at DESC LIMIT 10', [id]).then(v => v.reverse().forEach(x => ws.readyState === 1 && ws.send(JSON.stringify({ t: 'voice', ...x })))); }).catch(() => ws.close());
  }
  const beat = setInterval(() => { for (const s of sockets.values()) for (const c of s) { if (!c.alive) { c.terminate(); continue; } c.alive = false; c.ping(); } for (const s of rooms.values()) for (const c of s) { if (!c.alive) { c.terminate(); continue; } c.alive = false; c.ping(); if (c.turn = ((c.turn || 0) + 1) % 4) continue; c.recheck().catch(() => {}); } }, 30000); beat.unref();
}
