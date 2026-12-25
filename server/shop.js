import { Router } from 'express';
import { z } from 'zod';
import { cfg, prod } from './config.js';
import { inTx, one, q } from './db.js';
import { watching } from './live.js';
import { mail, pay } from './integrations.js';
import { Bad, audit, limit, need, uuid } from './security.js';
export const shop = Router();
const HELD = `(o.status='paid' OR (o.status='pending' AND o.hold_until>now()))`;
const sold = t => `(SELECT count(*)::int FROM seats s JOIN orders o ON o.id=s.order_id WHERE s.event_id=e.id AND s.tier='${t}' AND ${HELD}) AS sold_${t}`;
export const pub = `e.id,e.slug,e.title,e.dj_name,e.genre,e.town,e.blurb,e.lineup,e.series,e.series_name,e.bpm,e.starts_at,e.ends_at,e.price_std,e.price_vip,e.cap_std,e.cap_vip,e.status,${sold('std')},${sold('vip')}`;
export const PASS = { nights: 4, off: 0.2 };
const taken = async (t, e, tier, not) => (await t(`SELECT count(*)::int n FROM seats s JOIN orders o ON o.id=s.order_id WHERE s.event_id=$1 AND s.tier=$2 AND o.id<>$3 AND ${HELD}`, [e.id, tier, not]))[0].n >= e['cap_' + tier];
shop.get('/events', async (_q, res) => res.json({ events: (await q(`SELECT ${pub} FROM events e WHERE status IN('onsale','live') AND ends_at>now() ORDER BY starts_at LIMIT 90`)).map(e => ({ ...e, watching: watching(e.id) })) }));
shop.get('/tickets', need(), async (req, res) => res.json({
  tickets: await q(`SELECT t.id,t.tier,${pub} FROM tickets t JOIN events e ON e.id=t.event_id WHERE t.user_id=$1 AND NOT t.revoked ORDER BY e.starts_at DESC LIMIT 100`, [req.user.id]) }));
shop.get('/orders', need(), async (req, res) => res.json({ orders: await q(`SELECT o.id,o.tier,o.amount,o.status,o.created_at,e.title,(SELECT count(*)::int FROM seats WHERE order_id=o.id) AS nights FROM orders o JOIN events e ON e.id=o.event_id WHERE o.user_id=$1 AND o.status<>'expired' ORDER BY o.created_at DESC LIMIT 100`, [req.user.id]) }));
shop.post('/orders', need(), limit('order', 15, 600), async (req, res) => {
  const b = z.object({ event: z.uuid(), tier: z.enum(['std', 'vip']), pass: z.boolean().default(false) }).parse(req.body);
  // Event rows are locked while seats are counted, so two buyers can never get the last seat. Prices come from the database only.
  const order = await inTx(async t => {
    const [first] = await t('SELECT * FROM events WHERE id=$1', [b.event]); let ids = [b.event];
    if (b.pass) {
      if (!first?.series) throw new Bad(400, 'A pass is only for weekly shows.');
      ids = (await t(`SELECT id FROM events WHERE series=$1 AND starts_at>=$2 AND status IN('onsale','live') AND ends_at>now() ORDER BY starts_at LIMIT ${PASS.nights}`, [first.series, first.starts_at])).map(r => r.id);
      if (ids.length < PASS.nights) throw new Bad(409, 'There are not enough nights left for a pass.');
    }
    const es = await t('SELECT * FROM events WHERE id=ANY($1::uuid[]) ORDER BY id FOR UPDATE', [ids]), id = uuid(); let amount = 0;
    if (!es.length) throw new Bad(404, 'This show is not on sale.');
    await t(`UPDATE orders SET status='expired' WHERE user_id=$1 AND status='pending' AND id IN(SELECT order_id FROM seats WHERE event_id=ANY($2::uuid[]))`, [req.user.id, ids]);
    for (const e of es) {
      if (!['onsale', 'live'].includes(e.status) || new Date(e.ends_at) < new Date()) throw new Bad(404, 'This show is not on sale.');
      if ((await t('SELECT 1 FROM tickets WHERE user_id=$1 AND event_id=$2', [req.user.id, e.id])).length) throw new Bad(409, 'You already have a ticket for ' + (b.pass ? 'one of these nights.' : 'this show.'));
      if (await taken(t, e, b.tier, id)) throw new Bad(409, 'Sold out.');
      e.share = Math.round(e['price_' + b.tier] * (b.pass ? 1 - PASS.off : 1)); amount += e.share;
    }
    if (amount && !cfg.paystack && prod) throw new Bad(503, 'Card payments are not open yet.');
    await t(`INSERT INTO orders(id,user_id,event_id,tier,amount,hold_until) VALUES($1,$2,$3,$4,$5,now()+interval '15 minutes')`, [id, req.user.id, b.event, b.tier, amount]);
    for (const e of es) await t('INSERT INTO seats VALUES($1,$2,$3,$4)', [id, e.id, b.tier, e.share]);
    return { id, amount };
  });
  // Free shows are confirmed at once. Outside production, without payment keys, paid ones are too.
  if (!order.amount || !cfg.paystack) { await settle(order.id, order.amount, 'ZAR'); return res.json({ done: true }); }
  res.json({ pay: await pay.start(order, req.user.email) });
});
// Marks an order paid once, whatever number of times Paystack repeats the message.
export async function settle(ref, amount, currency) {
  if (!z.uuid().safeParse(ref).success) return 'unknown';
  const out = await inTx(async t => {
    const es = await t('SELECT * FROM events WHERE id IN(SELECT event_id FROM seats WHERE order_id=$1) ORDER BY id FOR UPDATE', [ref]), [o] = await t('SELECT * FROM orders WHERE id=$1 FOR UPDATE', [ref]);
    if (!o || !es.length) return { r: 'unknown' };
    if (!['pending', 'expired'].includes(o.status)) return { r: 'done' };
    const due = async why => { await t(`UPDATE orders SET status='refund_due',paid_at=now() WHERE id=$1`, [ref]); await t(`INSERT INTO audit(user_id,action,detail) VALUES($1,'refund_due',$2)`, [o.user_id, JSON.stringify({ order: ref, why, amount })]); return { r: 'refund_due' }; };
    if (currency !== 'ZAR' || Number(amount) !== o.amount) return due('wrong amount');
    for (const e of es) {
      if (await taken(t, e, o.tier, ref)) return due('sold out after hold ended');
      if ((await t('SELECT 1 FROM tickets WHERE user_id=$1 AND event_id=$2', [o.user_id, e.id])).length) return due('already has ticket');
    }
    await t(`UPDATE orders SET status='paid',paid_at=now() WHERE id=$1`, [ref]);
    for (const e of es) await t('INSERT INTO tickets(id,order_id,user_id,event_id,tier) VALUES($1,$2,$3,$4,$5)', [uuid(), ref, o.user_id, e.id, o.tier]);
    const [u] = await t('SELECT email FROM users WHERE id=$1', [o.user_id]);
    return { r: 'paid', to: u.email, title: es[0].title + (es.length > 1 ? `, ${es.length} nights` : ''), tier: o.tier };
  });
  if (out.r === 'paid') mail(out.to, `Your ${cfg.name} ticket: ${out.title}`, `You're in. ${out.tier === 'vip' ? 'VIP' : 'Standard'} ticket for ${out.title}.\n\nYour seat is waiting: ${cfg.origin}/#tickets`).catch(() => {});
  return out.r;
}
export async function paystackHook(req, res) {
  if (!Buffer.isBuffer(req.body) || !pay.signed(req.body, req.headers)) return res.sendStatus(401);
  let m; try { m = JSON.parse(req.body); } catch { return res.sendStatus(400); }
  if (m.event === 'charge.success') {
    // Never trust the message alone: ask Paystack directly what was paid.
    const d = await pay.verify(String(m.data?.reference || ''));
    if (d?.status === 'success') console.log('payment', await settle(d.reference, d.amount, d.currency));
  }
  res.sendStatus(200);
}
const PROV = ['Gauteng', 'KwaZulu-Natal', 'Western Cape', 'Eastern Cape', 'Limpopo', 'Mpumalanga', 'North West', 'Free State', 'Northern Cape'];
const HOSTS = ['youtube.com', 'youtu.be', 'soundcloud.com', 'mixcloud.com', 'drive.google.com', 'vimeo.com'];
const demo = z.string().max(400).refine(s => { try { const u = new URL(s), h = u.hostname.replace(/^www\.|^m\./, ''); return u.protocol === 'https:' && !u.username && !u.port && HOSTS.includes(h); } catch { return false; } }, 'Use a YouTube, SoundCloud, Mixcloud, Vimeo or Google Drive link.');
shop.get('/applications/mine', need(), async (req, res) => res.json({ application: await one('SELECT stage_name,status,total,created_at FROM applications WHERE user_id=$1 ORDER BY created_at DESC LIMIT 1', [req.user.id]) || null }));
shop.post('/applications', need(), limit('apply', 5, 3600), async (req, res) => {
  const s = (a, b) => z.string().trim().min(a).max(b);
  const b = z.object({ kind: z.enum(['DJ', 'Artist', 'Band']), stage_name: s(2, 40), province: z.enum(PROV), town: s(2, 60), genre: s(2, 40), demo_url: demo, tracklist: s(10, 3000), followers: z.coerce.number().int().min(0).max(1e8), original: z.boolean(), about: s(10, 1000), local: z.literal(true) }).parse(req.body);
  const r = await q(`INSERT INTO applications(id,user_id,kind,stage_name,province,town,genre,demo_url,tracklist,followers,original,about) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12) ON CONFLICT DO NOTHING RETURNING id`,
    [uuid(), req.user.id, b.kind, b.stage_name, b.province, b.town, b.genre, b.demo_url, b.tracklist, b.followers, b.original, b.about]);
  if (!r.length) throw new Bad(409, 'Your demo is already being reviewed.');
  await audit(req, 'demo_sent'); res.json({ ok: true });
});
