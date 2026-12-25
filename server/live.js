import { Router } from 'express';
import { WebSocketServer } from 'ws';
import { z } from 'zod';
import { cfg } from './config.js';
import { one, q } from './db.js';
import { stream } from './integrations.js';
import { Bad, allow, audit, limit, need, open, readCookie, sha, userOf, uuid } from './security.js';
export const live = Router();
const staff = (u, e) => (u.role === 'admin' && u.mfa) || (!!e.dj_id && e.dj_id === u.id);
async function pass(u, id) {
  if (!z.uuid().safeParse(id).success) return null;
  const e = await one('SELECT * FROM events WHERE id=$1', [id]); if (!e) return null;
  const t = await one('SELECT * FROM tickets WHERE user_id=$1 AND event_id=$2 AND NOT revoked', [u.id, id]);
  const s = staff(u, e); return s || t ? { e, t, staff: s, vip: s || t.tier === 'vip' } : null;
}
// One ticket, one screen: the seat belongs to one signed-in device, refreshed every 30 seconds.
live.post('/watch', need(), limit('watch', 40, 60), async (req, res) => {
  const b = z.object({ event: z.uuid(), take: z.boolean().optional(), play: z.boolean().optional() }).parse(req.body);
  const p = await pass(req.user, b.event); if (!p) throw new Bad(403, 'You need a ticket for this show.');
  if (!p.staff) {
    const r = await q(`UPDATE tickets SET seat_session=$2,seat_until=now()+interval '75 seconds' WHERE id=$1 AND (seat_session=$2 OR seat_session IS NULL OR seat_until<now() OR $3::boolean) RETURNING id`, [p.t.id, req.user.session, !!b.take]);
    if (!r.length) throw new Bad(409, 'This ticket is being watched on another device.');
  }
  const on = p.e.status === 'live' && p.e.stream_uid && stream.ready();
  res.json({ status: p.e.status, tier: p.staff ? 'staff' : p.t.tier, vip: p.vip, live: !!on, src: on && b.play !== false ? stream.url(p.e.stream_uid) : null });
});
live.get('/studio', need('dj', 'admin'), async (req, res) => res.json({ djShare: cfg.djShare, events: await q(`SELECT id,title,starts_at,status,cap_std,cap_vip,(stream_secret IS NOT NULL) AS has_key,
 (SELECT count(*)::int FROM tickets WHERE event_id=events.id AND NOT revoked) AS sold,
 (SELECT coalesce(sum(s.share),0)::int FROM seats s JOIN orders o ON o.id=s.order_id WHERE s.event_id=events.id AND o.status='paid') AS gross FROM events WHERE dj_id=$1 ORDER BY starts_at DESC LIMIT 50`, [req.user.id]) }));
live.post('/studio/key', need('dj', 'admin'), limit('key', 10, 600), async (req, res) => {
  const e = await one('SELECT * FROM events WHERE id=$1 AND dj_id=$2', [z.uuid().parse(req.body?.event), req.user.id]);
  if (!e?.stream_secret) throw new Bad(404, 'No stream has been made for this show yet.');
  await audit(req, 'stream_key_viewed', { event: e.id }); res.json(JSON.parse(open(e.stream_secret)));
});
live.post('/studio/live', need('dj', 'admin'), async (req, res) => {
  const b = z.object({ event: z.uuid(), on: z.boolean() }).parse(req.body);
  const r = await q(`UPDATE events SET status=$3 WHERE id=$1 AND dj_id=$2 AND status=$4 RETURNING id`, [b.event, req.user.id, b.on ? 'live' : 'ended', b.on ? 'onsale' : 'live']);
  if (!r.length) throw new Bad(409, 'This show cannot change to that state.'); await audit(req, b.on ? 'go_live' : 'end_show', { event: b.event }); res.json({ ok: true });
});

const rooms = new Map();
const cast = (id, m) => { const s = JSON.stringify(m); for (const c of rooms.get(id) || []) if (c.readyState === 1 && c.bufferedAmount < 1e6) c.send(s); };
export const watching = id => new Set([...rooms.get(id) || []].map(c => c.uid)).size;
const hearts = new Map(), stale = new Set(), count = id => stale.add(id);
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
      if (u.pathname !== '/chat' || req.headers.origin !== cfg.origin) return shut(sock, 403);
      if (!allow('ws' + ip, 600, 60) || !allow('wsu' + sha(readCookie(req) || ''), 20, 60)) return shut(sock, 429);
      const user = await userOf(req); if (!user) return shut(sock, 401);
      const p = await pass(user, u.searchParams.get('event')); if (!p) return shut(sock, 403);
      if ([...rooms.get(p.e.id) || []].filter(c => c.uid === user.id).length >= 3) return shut(sock, 429);
      wss.handleUpgrade(req, sock, head, ws => join(ws, req, user, p));
    } catch (e) { console.error('chat', e.message); shut(sock, 500); }
  });
  function join(ws, req, user, p) {
    const id = p.e.id; ws.uid = user.id; ws.alive = true;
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
          const x = { id: uuid(), name: u.name, dj: now.e.dj_id === u.id, body };
          await q('INSERT INTO messages(id,event_id,user_id,name,dj,body) VALUES($1,$2,$3,$4,$5,$6)', [x.id, id, u.id, x.name, x.dj, body]); cast(id, { t: 'msg', ...x });
        } else {
          if (!now.staff) return say('Only the DJ can do that.');
          const x = await one('SELECT user_id FROM messages WHERE id=$1 AND event_id=$2', [m.id, id]); if (!x) return;
          if (m.t === 'mute') await q('INSERT INTO mutes VALUES($1,$2) ON CONFLICT DO NOTHING', [id, x.user_id]);
          await q('DELETE FROM messages WHERE id=$1', [m.id]); await audit({ user: u, ip: null }, 'chat_' + m.t, { event: id, target: x.user_id }); cast(id, { t: 'del', id: m.id });
        }
      } catch (e) { if (!(e instanceof SyntaxError)) console.error('chat', e.message); say('That message could not be sent.'); }
    });
    q('SELECT id,name,dj,body FROM messages WHERE event_id=$1 ORDER BY created_at DESC LIMIT 60', [id]).then(h => { ws.readyState === 1 && ws.send(JSON.stringify({ t: 'hello', staff: p.staff, vip: p.vip, history: h.reverse() })); count(id); }).catch(() => ws.close());
  }
  const beat = setInterval(() => { for (const s of rooms.values()) for (const c of s) { if (!c.alive) { c.terminate(); continue; } c.alive = false; c.ping(); if (c.turn = ((c.turn || 0) + 1) % 4) continue; c.recheck().catch(() => {}); } }, 30000); beat.unref();
}
