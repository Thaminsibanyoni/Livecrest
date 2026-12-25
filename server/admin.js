import { Router } from 'express';
import { z } from 'zod';
import { cfg } from './config.js';
import { inTx, one, q } from './db.js';
import { ffmpeg } from './audio.js';
import { watching } from './live.js';
import { mail, stream } from './integrations.js';
import { Bad, audit, need, seal, uuid } from './security.js';
export const admin = Router(); admin.use(need('admin'));
const MAX = { mixing: 25, selection: 20, energy: 20, following: 20, sound: 15 };
admin.get('/', async (_r, res) => {
  const events = await q(`SELECT e.id,e.title,e.dj_name,e.starts_at,e.status,e.cap_std,e.cap_vip,e.series_name,(e.paid_out_at IS NOT NULL) AS paid_out,(e.stream_uid IS NOT NULL) AS has_stream,
   count(o.id) FILTER(WHERE o.status='paid' AND s.tier='std')::int AS std, count(o.id) FILTER(WHERE o.status='paid' AND s.tier='vip')::int AS vip,
   coalesce(sum(s.share) FILTER(WHERE o.status='paid'),0)::int AS gross FROM events e LEFT JOIN seats s ON s.event_id=e.id LEFT JOIN orders o ON o.id=s.order_id GROUP BY e.id ORDER BY e.starts_at LIMIT 300`);
  res.json({ events: events.map(e => ({ ...e, watching: watching(e.id) })), djShare: cfg.djShare,
    totals: await one(`SELECT (SELECT count(*)::int FROM users) AS members,(SELECT count(*)::int FROM users WHERE created_at>now()-interval '7 days') AS fresh,(SELECT count(*)::int FROM users WHERE role='dj') AS performers,(SELECT count(*)::int FROM tickets WHERE NOT revoked) AS tickets,(SELECT coalesce(sum(amount),0)::int FROM orders WHERE status='paid') AS sales`),
    ready: { payments: !!cfg.paystack, email: !!cfg.resend, video: stream.ready(), sound: ffmpeg && stream.ready() },
    applications: await q(`SELECT a.*,u.email FROM applications a JOIN users u ON u.id=a.user_id ORDER BY (a.status='pending') DESC,a.created_at LIMIT 100`),
    djs: await q(`SELECT DISTINCT ON(u.id) u.id,a.stage_name,a.kind FROM users u JOIN applications a ON a.user_id=u.id WHERE u.role='dj' AND a.status='approved'`),
    reported: await q(`SELECT p.id,p.author,p.body,count(*)::int AS n FROM reports r JOIN posts p ON p.id=r.post_id WHERE NOT p.hidden GROUP BY p.id ORDER BY n DESC LIMIT 50`),
    refunds: await q(`SELECT o.id,o.amount,u.email,e.title FROM orders o JOIN users u ON u.id=o.user_id JOIN events e ON e.id=o.event_id WHERE o.status='refund_due'`),
    audit: await q(`SELECT a.action,a.ip,a.at,u.name FROM audit a LEFT JOIN users u ON u.id=a.user_id ORDER BY a.id DESC LIMIT 40`) });
});
admin.post('/review', async (req, res) => {
  const b = z.object({ id: z.uuid(), approve: z.boolean(), scores: z.object(Object.fromEntries(Object.entries(MAX).map(([k, m]) => [k, z.number().int().min(0).max(m)]))) }).parse(req.body);
  const total = Object.values(b.scores).reduce((a, c) => a + c, 0);
  if (b.approve && total < 70) throw new Bad(400, 'A performer needs 70 or more to get the stage.');
  const a = await inTx(async t => {
    const [r] = await t(`UPDATE applications SET status=$2,scores=$3,total=$4 WHERE id=$1 AND status='pending' RETURNING user_id,stage_name`, [b.id, b.approve ? 'approved' : 'declined', JSON.stringify(b.scores), total]);
    if (!r) throw new Bad(409, 'Already reviewed.');
    if (b.approve) await t(`UPDATE users SET role='dj' WHERE id=$1 AND role='fan'`, [r.user_id]); return r;
  });
  const u = await one('SELECT email FROM users WHERE id=$1', [a.user_id]);
  mail(u.email, `Your ${cfg.name} demo`, b.approve ? `${a.stage_name}, you scored ${total}/100 and the stage is yours. Sign in to open your studio.` : `${a.stage_name}, you scored ${total}/100 this time. The mark to reach is 70. You're welcome to send a new demo.`).catch(() => {});
  await audit(req, b.approve ? 'demo_approved' : 'demo_declined', { id: b.id, total }); res.json({ ok: true, total });
});
admin.post('/events', async (req, res) => {
  const s = (a, b) => z.string().trim().min(a).max(b), n = (a, b) => z.number().int().min(a).max(b);
  const b = z.object({ title: s(3, 60), dj: z.uuid(), genre: s(2, 40), town: s(2, 60), blurb: s(10, 300), bpm: n(60, 200), starts_at: z.iso.datetime(), hours: n(1, 12), weeks: n(1, 13).default(1), price_std: n(0, 1e6), price_vip: n(0, 1e6), cap_std: n(1, 1e5), cap_vip: n(0, 2000), lineup: z.array(z.object({ name: s(2, 40), kind: z.enum(['DJ', 'Artist', 'Band']), time: z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/) })).max(20).default([]) }).parse(req.body);
  const dj = await one(`SELECT a.stage_name FROM users u JOIN applications a ON a.user_id=u.id AND a.status='approved' WHERE u.id=$1 AND u.role='dj' LIMIT 1`, [b.dj]); if (!dj) throw new Bad(400, 'Choose an approved performer.');
  const start = new Date(b.starts_at); if (start < new Date()) throw new Bad(400, 'The show must start in the future.');
  // Weekly shows: one row per night, tied together by a series. South Africa has no clock changes, so 7 days is always the same local time.
  const series = b.weeks > 1 ? uuid() : null, base = b.title.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, ''), ids = [];
  await inTx(async t => { for (let w = 0; w < b.weeks; w++) {
    const id = uuid(), at = new Date(+start + w * 6048e5); ids.push(id);
    await t(`INSERT INTO events(id,slug,title,dj_id,dj_name,genre,town,blurb,bpm,starts_at,ends_at,price_std,price_vip,cap_std,cap_vip,lineup,series,series_name) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18)`,
      [id, base + '-' + id.slice(0, 8), b.title, b.dj, dj.stage_name, b.genre, b.town, b.blurb, b.bpm, at, new Date(+at + b.hours * 36e5), b.price_std, b.price_vip, b.cap_std, b.cap_vip, JSON.stringify(b.lineup), series, series && b.title]);
  } });
  await audit(req, 'event_made', { ids }); res.json({ ids });
});
admin.post('/events/status', async (req, res) => {
  const b = z.object({ id: z.uuid(), status: z.enum(['onsale', 'live', 'ended']) }).parse(req.body), from = { onsale: 'draft', live: 'onsale', ended: 'live' }[b.status];
  if (!(await q(`UPDATE events SET status=$2 WHERE status=$3 AND (id=$1 OR ($2='onsale' AND series=(SELECT series FROM events WHERE id=$1))) RETURNING id`, [b.id, b.status, from])).length) throw new Bad(409, 'That step is not possible now.');
  await audit(req, 'event_' + b.status, { id: b.id }); res.json({ ok: true });
});
admin.post('/events/stream', async (req, res) => {
  const e = await one('SELECT * FROM events WHERE id=$1', [z.uuid().parse(req.body?.id)]); if (!e || e.stream_uid) throw new Bad(409, 'This show already has a stream.');
  if (!cfg.cf.account || !cfg.cf.token) throw new Bad(503, 'Add the Cloudflare Stream settings first.');
  const r = await stream.create(e.title);
  await q('UPDATE events SET stream_uid=$2,stream_secret=$3 WHERE id=$1', [e.id, r.uid, seal(JSON.stringify({ server: r.rtmps.url, key: r.rtmps.streamKey }))]);
  await audit(req, 'stream_made', { id: e.id }); res.json({ ok: true });
});
// Refund the money in Paystack first, then record it here.
admin.post('/refunded', async (req, res) => { const id = z.uuid().parse(req.body?.id); if (!(await q(`UPDATE orders SET status='refunded' WHERE id=$1 AND status='refund_due' RETURNING id`, [id])).length) throw new Bad(409, 'Not waiting for a refund.'); await audit(req, 'refunded', { id }); res.json({ ok: true }); });
admin.post('/payout', async (req, res) => { const id = z.uuid().parse(req.body?.id); if (!(await q(`UPDATE events SET paid_out_at=now() WHERE id=$1 AND status='ended' AND paid_out_at IS NULL RETURNING id`, [id])).length) throw new Bad(409, 'Only a finished show that is not paid yet can be marked.'); await audit(req, 'payout_marked', { id }); res.json({ ok: true }); });
admin.get('/people', async (req, res) => {
  const s = z.string().max(80).default('').parse(req.query.q).replace(/[\\%_]/g, '\\$&');
  res.json({ people: await q(`SELECT u.id,u.name,u.email,u.role,u.verified,u.banned,u.totp_on,u.created_at,(SELECT count(*)::int FROM tickets WHERE user_id=u.id AND NOT revoked) AS tickets FROM users u WHERE u.name ILIKE $1 OR u.email ILIKE $1 ORDER BY u.created_at DESC LIMIT 50`, ['%' + s + '%']) });
});
admin.post('/people', async (req, res) => {
  const b = z.object({ id: z.uuid(), ban: z.boolean() }).parse(req.body), r = await q(`UPDATE users SET banned=$2 WHERE id=$1 AND role<>'admin' RETURNING id`, [b.id, b.ban]); if (!r.length) throw new Bad(409, 'An admin cannot be blocked here.');
  if (b.ban) await q('DELETE FROM sessions WHERE user_id=$1', [b.id]); await audit(req, b.ban ? 'person_blocked' : 'person_unblocked', { id: b.id }); res.json({ ok: true });
});
