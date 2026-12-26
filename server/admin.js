import { Router } from 'express';
import { z } from 'zod';
import { uploads } from './files.js';
import { cfg, floor } from './config.js';
import { inTx, one, q } from './db.js';
import { ffmpeg } from './audio.js';
import { watching } from './live.js';
import { notify } from './notify.js';
import { cancelShow, ensureStream, setStatus } from './shows.js';
import { refunded } from './shop.js';
import { mail, pay, stream } from './integrations.js';
import { Bad, audit, need, seal, uuid } from './security.js';
export const admin = Router(); admin.use(need('admin'));
const MAX = { mixing: 25, selection: 20, energy: 20, following: 20, sound: 15 };
admin.get('/', async (_r, res) => {
  const events = await q(`SELECT e.id,e.title,e.dj_name,e.starts_at,e.status,e.cap_std,e.cap_vip,e.series_name,coalesce(e.dj_share,$1::real) AS share,(e.paid_out_at IS NOT NULL) AS paid_out,(e.stream_uid IS NOT NULL) AS has_stream,
   count(o.id) FILTER(WHERE o.status='paid' AND s.tier='std' AND s.counts)::int AS std, count(o.id) FILTER(WHERE o.status='paid' AND s.tier='vip' AND s.counts)::int AS vip,
   coalesce(sum(s.share) FILTER(WHERE o.status='paid'),0)::int-(SELECT coalesce(sum(r.amount),0)::int FROM refunds r JOIN orders o ON o.id=r.order_id WHERE r.event_id=e.id AND o.status='paid') AS gross,(SELECT count(*)::int FROM songs WHERE event_id=e.id) AS songs FROM events e LEFT JOIN seats s ON s.event_id=e.id LEFT JOIN orders o ON o.id=s.order_id GROUP BY e.id ORDER BY e.starts_at LIMIT 300`, [cfg.djShare]);
  res.json({ events: events.map(e => ({ ...e, watching: watching(e.id) })), djShare: cfg.djShare,
    totals: await one(`SELECT (SELECT count(*)::int FROM users) AS members,(SELECT count(*)::int FROM users WHERE created_at>now()-interval '7 days') AS fresh,(SELECT count(*)::int FROM users WHERE role='dj') AS performers,(SELECT count(*)::int FROM tickets WHERE NOT revoked) AS tickets,(SELECT coalesce(sum(amount),0)::int FROM orders WHERE status='paid') AS sales`),
    ready: { phones: !!cfg.vapid.pub, payments: !!cfg.paystack, email: !!cfg.resend, uploads: uploads.ready, video: stream.ready(), sound: ffmpeg && stream.ready() },
    applications: await q(`SELECT a.*,u.email FROM applications a JOIN users u ON u.id=a.user_id ORDER BY (a.status='pending') DESC,a.created_at LIMIT 100`),
    djs: await q(`SELECT DISTINCT ON(u.id) u.id,a.stage_name,a.kind FROM users u JOIN applications a ON a.user_id=u.id WHERE u.role='dj' AND a.status='approved'`),
    reported: await q(`SELECT p.id,p.author,p.body,count(*)::int AS n FROM reports r JOIN posts p ON p.id=r.post_id WHERE NOT p.hidden GROUP BY p.id ORDER BY n DESC LIMIT 50`),
    refunds: await q(`SELECT r.id,r.amount,r.why,r.status,u.email,e.title FROM refunds r JOIN orders o ON o.id=r.order_id JOIN users u ON u.id=o.user_id JOIN events e ON e.id=coalesce(r.event_id,o.event_id) WHERE r.status<>'done' ORDER BY r.created_at LIMIT 200`),
    days: await q(`SELECT to_char(d,'YYYY-MM-DD') AS day,coalesce((SELECT sum(amount)::int FROM orders WHERE status='paid' AND (paid_at AT TIME ZONE 'Africa/Johannesburg')::date=d::date),0) AS sales FROM generate_series((now() AT TIME ZONE 'Africa/Johannesburg')::date-13,(now() AT TIME ZONE 'Africa/Johannesburg')::date,'1 day') d ORDER BY d`),
    promos: await q(`SELECT p.*,(SELECT count(*)::int FROM orders WHERE promo=p.code AND status='paid') AS used FROM promos p ORDER BY expires_at DESC LIMIT 50`),
    settings: { djShare: cfg.djShare, passOff: cfg.passOff, stdMin: cfg.stdMin, stdHour: cfg.stdHour, vipMin: cfg.vipMin, vipHour: cfg.vipHour, notice: cfg.notice, demos: cfg.demos },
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
  await notify([a.user_id], 'team', b.approve ? `You scored ${total} and the stage is yours. Open your studio.` : `Your demo scored ${total}. You need 70. You can send a new one.`, b.approve ? 'studio' : 'perform', { once: 'review' + b.id });
  mail(u.email, `Your ${cfg.name} demo`, b.approve ? `${a.stage_name}, you scored ${total}/100 and the stage is yours. Sign in to open your studio.` : `${a.stage_name}, you scored ${total}/100 this time. The mark to reach is 70. You're welcome to send a new demo.`).catch(() => {});
  await audit(req, b.approve ? 'demo_approved' : 'demo_declined', { id: b.id, total }); res.json({ ok: true, total });
});
admin.post('/events', async (req, res) => {
  const s = (a, b) => z.string().trim().min(a).max(b), n = (a, b) => z.number().int().min(a).max(b);
  const b = z.object({ title: s(3, 60), dj: z.uuid(), genre: s(2, 40), town: s(2, 60), blurb: s(10, 300), bpm: n(60, 200), starts_at: z.iso.datetime(), hours: n(1, 12), weeks: n(1, 13).default(1), price_std: n(0, 1e6), price_vip: n(0, 5e6), cap_std: n(1, 1e5), cap_vip: n(0, 2000), lineup: z.array(z.object({ name: s(2, 40), kind: z.enum(['DJ', 'Artist', 'Band']), time: z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/) })).max(20).default([]) }).parse(req.body);
  // A show is either free for everyone or priced at or above the lowest prices for its length.
  if (b.price_std || b.price_vip) for (const [t, n] of [['std', 'Listen'], ['vip', 'VIP']]) if (b['price_' + t] < floor(t, b.hours)) throw new Bad(400, `${n} for ${b.hours} hour${b.hours > 1 ? 's' : ''} must be R${floor(t, b.hours) / 100} or more.`);
  const dj = await one(`SELECT a.stage_name FROM users u JOIN applications a ON a.user_id=u.id AND a.status='approved' WHERE u.id=$1 AND u.role='dj' LIMIT 1`, [b.dj]); if (!dj) throw new Bad(400, 'Choose an approved performer.');
  const start = new Date(b.starts_at); if (start < new Date()) throw new Bad(400, 'The show must start in the future.');
  // Weekly shows: one row per night, tied together by a series. South Africa has no clock changes, so 7 days is always the same local time.
  const series = b.weeks > 1 ? uuid() : null, base = b.title.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, ''), ids = [];
  await inTx(async t => { for (let w = 0; w < b.weeks; w++) {
    const id = uuid(), at = new Date(+start + w * 6048e5); ids.push(id);
    await t(`INSERT INTO events(id,slug,title,dj_id,dj_name,genre,town,blurb,bpm,starts_at,ends_at,price_std,price_vip,cap_std,cap_vip,lineup,series,series_name,dj_share) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19)`,
      [id, base + '-' + id.slice(0, 8), b.title, b.dj, dj.stage_name, b.genre, b.town, b.blurb, b.bpm, at, new Date(+at + b.hours * 36e5), b.price_std, b.price_vip, b.cap_std, b.cap_vip, JSON.stringify(b.lineup), series, series && b.title, cfg.djShare]);
  } });
  await audit(req, 'event_made', { ids }); await notify([b.dj], 'team', `You are booked for ${b.title}${b.weeks > 1 ? `, ${b.weeks} weeks` : ''}.`, 'studio-shows', { once: 'booked' + ids[0] }); res.json({ ids });
});
admin.post('/events/status', async (req, res) => { const b = z.object({ id: z.uuid(), status: z.enum(['onsale', 'live', 'ended']) }).parse(req.body); await setStatus(b.id, b.status); await audit(req, 'event_' + b.status, { id: b.id }); res.json({ ok: true }); });
admin.post('/events/stream', async (req, res) => { const e = await one('SELECT * FROM events WHERE id=$1', [z.uuid().parse(req.body?.id)]); if (!e || e.stream_uid) throw new Bad(409, 'This show already has a stream.'); await ensureStream(e); await audit(req, 'stream_made', { id: e.id }); res.json({ ok: true }); });
admin.post('/events/cancel', async (req, res) => { const id = z.uuid().parse(req.body?.id), refunds = await cancelShow(id); await audit(req, 'event_cancelled', { id, refunds }); res.json({ refunds }); });
// Refunds go back through Paystack to the card that paid. The row is claimed first, so a double click can never pay twice.
admin.post('/refund', async (req, res) => {
  const b = z.object({ id: z.uuid(), byHand: z.boolean().default(false) }).parse(req.body), [r] = await q(`UPDATE refunds SET status='sent' WHERE id=$1 AND status IN('due','failed') RETURNING *`, [b.id]); if (!r) throw new Bad(409, 'This refund is already on its way.');
  if (b.byHand) await refunded(r.order_id, r.amount, true);
  else { if (!cfg.paystack) { await q(`UPDATE refunds SET status='due' WHERE id=$1`, [r.id]); throw new Bad(503, 'Card payments are not set up.'); }
    // If the answer is lost we do not know whether Paystack took it, so it stays "sent" for a person to check. It is never sent again by itself.
    try { await pay.refund(r.order_id, r.amount); } catch { await audit(req, 'refund_unclear', { id: r.id }); throw new Bad(502, 'Paystack did not confirm. Check the refund in Paystack before you try anything else.'); } }
  await audit(req, 'refund_sent', { id: r.id, amount: r.amount, byHand: b.byHand }); res.json({ ok: true });
});
admin.post('/promo', async (req, res) => {
  const b = z.object({ code: z.string().trim().toUpperCase().regex(/^[A-Z0-9]{3,20}$/, 'Use 3 to 20 letters and numbers.'), off: z.number().int().min(1).max(100), uses: z.number().int().min(1).max(100000), days: z.number().int().min(1).max(365) }).parse(req.body);
  if (!(await q(`INSERT INTO promos(code,off,uses,expires_at) VALUES($1,$2,$3,now()+$4::int*interval '1 day') ON CONFLICT DO NOTHING RETURNING code`, [b.code, b.off, b.uses, b.days])).length) throw new Bad(409, 'That code exists already.'); await audit(req, 'promo_made', b); res.json({ ok: true });
});
admin.post('/promo/active', async (req, res) => { const b = z.object({ code: z.string().max(20), on: z.boolean() }).parse(req.body); await q('UPDATE promos SET active=$2 WHERE code=$1', [b.code, b.on]); await audit(req, 'promo_switch', b); res.json({ ok: true }); });
admin.post('/settings', async (req, res) => {
  const b = z.object({ djShare: z.number().min(0).max(1), passOff: z.number().min(0).max(.9), stdMin: z.number().int().min(0).max(1e6), stdHour: z.number().int().min(0).max(1e6), vipMin: z.number().int().min(0).max(1e6), vipHour: z.number().int().min(0).max(1e6), notice: z.string().trim().max(200), demos: z.boolean() }).parse(req.body);
  for (const [k, v] of Object.entries(b)) await q('INSERT INTO settings VALUES($1,$2) ON CONFLICT(key) DO UPDATE SET value=$2', [k, JSON.stringify(v)]); Object.assign(cfg, b); await audit(req, 'settings_changed', b); res.json({ ok: true });
});
admin.post('/announce', async (req, res) => {
  const b = z.object({ to: z.enum(['all', 'dj']), text: z.string().trim().min(3).max(280) }).parse(req.body), ids = (await q(`SELECT id FROM users WHERE verified AND NOT banned AND ($1='all' OR role='dj')`, [b.to])).map(r => r.id);
  const n = await notify(ids, 'team', b.text, 'shows'); await audit(req, 'announcement', { to: b.to, n }); res.json({ n });
});
admin.post('/payout', async (req, res) => { const id = z.uuid().parse(req.body?.id); if (!(await q(`UPDATE events SET paid_out_at=now() WHERE id=$1 AND status='ended' AND paid_out_at IS NULL RETURNING id,title,dj_id`, [id])).map(e => e.dj_id && notify([e.dj_id], 'team', `Your payout for ${e.title} was sent.`, 'studio-earnings', { once: 'payout' + e.id })).length) throw new Bad(409, 'Only a finished show that is not paid yet can be marked.'); await audit(req, 'payout_marked', { id }); res.json({ ok: true }); });
admin.get('/people', async (req, res) => {
  const s = z.string().max(80).default('').parse(req.query.q).replace(/[\\%_]/g, '\\$&');
  res.json({ people: await q(`SELECT u.id,u.name,u.handle,u.email,u.role,u.verified,u.banned,u.totp_on,u.created_at,(SELECT count(*)::int FROM tickets WHERE user_id=u.id AND NOT revoked) AS tickets FROM users u WHERE u.name ILIKE $1 OR u.email ILIKE $1 ORDER BY u.created_at DESC LIMIT 50`, ['%' + s + '%']) });
});
admin.post('/people', async (req, res) => {
  const b = z.object({ id: z.uuid(), ban: z.boolean() }).parse(req.body), r = await q(`UPDATE users SET banned=$2 WHERE id=$1 AND role<>'admin' RETURNING id`, [b.id, b.ban]); if (!r.length) throw new Bad(409, 'An admin cannot be blocked here.');
  if (b.ban) await q('DELETE FROM sessions WHERE user_id=$1', [b.id]); await audit(req, b.ban ? 'person_blocked' : 'person_unblocked', { id: b.id }); res.json({ ok: true });
});
