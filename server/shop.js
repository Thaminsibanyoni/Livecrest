import { Router } from 'express';
import { z } from 'zod';
import { cfg, prod } from './config.js';
import { inTx, one, q } from './db.js';
import { watching } from './live.js';
import { admins, notify } from './notify.js';
import { mail, pay } from './integrations.js';
import { Bad, audit, limit, need, uuid } from './security.js';
export const shop = Router();
const HELD = `(o.status='paid' OR (o.status='pending' AND o.hold_until>now()))`;
const sold = t => `(SELECT count(*)::int FROM seats s JOIN orders o ON o.id=s.order_id WHERE s.event_id=e.id AND s.tier='${t}' AND s.counts AND ${HELD}) AS sold_${t}`;
export const pub = `e.id,e.slug,e.title,e.dj_name,e.genre,e.town,e.blurb,e.lineup,e.series,e.series_name,e.bpm,e.starts_at,e.ends_at,e.price_std,e.price_vip,e.cap_std,e.cap_vip,e.status,(SELECT handle FROM users WHERE id=e.dj_id) AS dj_handle,${sold('std')},${sold('vip')}`;
export const PASS = { nights: 4, get off() { return cfg.passOff; } };
const taken = async (t, e, tier, not) => (await t(`SELECT count(*)::int n FROM seats s JOIN orders o ON o.id=s.order_id WHERE s.event_id=$1 AND s.tier=$2 AND s.counts AND o.id<>$3 AND ${HELD}`, [e.id, tier, not]))[0].n >= e['cap_' + tier];
shop.get('/events', async (_q, res) => res.json({ events: (await q(`SELECT ${pub} FROM events e WHERE status IN('onsale','live') AND ends_at>now() ORDER BY starts_at LIMIT 90`)).map(e => ({ ...e, watching: watching(e.id) })) }));
// A performer's own link. The page tells us it was opened, and later orders say whose link brought the buyer.
shop.post('/link', limit('link', 30, 600), async (req, res) => { const [e] = await q(`UPDATE events SET link_visits=link_visits+1 WHERE id=$1 AND status IN('onsale','live') RETURNING dj_id`, [z.uuid().parse(req.body?.event)]); res.json({ handle: e?.dj_id ? (await one('SELECT handle FROM users WHERE id=$1', [e.dj_id])).handle : null }); });
shop.get('/tickets', need(), async (req, res) => res.json({
  tickets: await q(`SELECT t.id AS ticket,t.tier,(t.given_at IS NOT NULL) AS given,${pub} FROM tickets t JOIN events e ON e.id=t.event_id WHERE t.user_id=$1 AND NOT t.revoked ORDER BY e.starts_at DESC LIMIT 100`, [req.user.id]) }));
shop.get('/orders', need(), async (req, res) => res.json({ orders: await q(`SELECT o.id,o.tier,o.amount,o.status,o.created_at,e.title,o.upgrade,(SELECT count(*)::int FROM seats WHERE order_id=o.id) AS nights,(SELECT coalesce(sum(amount),0)::int FROM refunds WHERE order_id=o.id) AS back,(SELECT bool_and(status='done') FROM refunds WHERE order_id=o.id) AS back_done FROM orders o JOIN events e ON e.id=o.event_id WHERE o.user_id=$1 AND o.status<>'expired' ORDER BY o.created_at DESC LIMIT 100`, [req.user.id]) }));
const Promo = z.string().trim().toUpperCase().regex(/^[A-Z0-9]{3,20}$/, 'That promo code is not valid.').nullish().or(z.literal('').transform(() => null));
// Works out what an order costs. With lock on, rows are held so that two buyers can never get the last seat.
async function quote(t, user, b, lock) {
  const [first] = await t('SELECT * FROM events WHERE id=$1', [b.event]); let ids = [b.event];
  if (b.upgrade) b.tier = 'vip';
  if (b.pass) {
    if (!first?.series || b.upgrade) throw new Bad(400, 'A pass is only for weekly shows.');
    ids = (await t(`SELECT id FROM events WHERE series=$1 AND starts_at>=$2 AND status IN('onsale','live') AND ends_at>now() ORDER BY starts_at LIMIT ${PASS.nights}`, [first.series, first.starts_at])).map(r => r.id);
    if (ids.length < PASS.nights) throw new Bad(409, 'There are not enough nights left for a pass.');
  }
  const es = await t('SELECT * FROM events WHERE id=ANY($1::uuid[]) ORDER BY id' + (lock ? ' FOR UPDATE' : ''), [ids]), id = uuid(); if (!es.length) throw new Bad(404, 'This show is not on sale.');
  if (lock) await t(`UPDATE orders SET status='expired' WHERE user_id=$1 AND status='pending' AND id IN(SELECT order_id FROM seats WHERE event_id=ANY($2::uuid[]))`, [user.id, ids]);
  let cut = 0;
  if (b.promo) {
    const [p] = await t('SELECT * FROM promos WHERE code=$1 AND active AND expires_at>now()' + (lock ? ' FOR UPDATE' : ''), [b.promo]); if (!p) throw new Bad(400, 'That promo code is not valid.');
    const [{ n, mine }] = await t(`SELECT count(*)::int n,count(*) FILTER(WHERE o.user_id=$2)::int mine FROM orders o WHERE o.promo=$1 AND ${HELD}`, [b.promo, user.id]); if (mine) throw new Bad(409, 'You have used this promo code already.'); if (n >= p.uses) throw new Bad(409, 'This promo code is used up.'); cut = p.off / 100;
  }
  let amount = 0, full = 0;
  for (const e of es) {
    if (!['onsale', 'live'].includes(e.status) || new Date(e.ends_at) < new Date()) throw new Bad(404, 'This show is not on sale.');
    const [has] = await t('SELECT tier FROM tickets WHERE user_id=$1 AND event_id=$2 AND NOT revoked', [user.id, e.id]);
    if (b.upgrade ? has?.tier !== 'std' : has) throw new Bad(409, b.upgrade ? 'Only a standard ticket can be upgraded.' : 'You already have a ticket for ' + (b.pass ? 'one of these nights.' : 'this show.'));
    if (await taken(t, e, b.tier, id)) throw new Bad(409, b.upgrade ? 'VIP is sold out.' : 'Sold out.');
    const base = b.upgrade ? Math.max(0, e.price_vip - e.price_std) : e['price_' + b.tier]; full += base; e.share = Math.round(base * (b.pass && b.tier === 'std' ? 1 - PASS.off : 1) * (1 - cut)); if (b.tier === 'vip' && !b.upgrade) e.share = Math.max(e.share, cfg.vipMin); amount += e.share;
  }
  return { id, es, amount, full };
}
const Buy = z.object({ event: z.uuid(), tier: z.enum(['std', 'vip']).default('vip'), pass: z.boolean().default(false), upgrade: z.boolean().default(false), promo: Promo, via: z.string().max(25).nullish() });
shop.post('/quote', need(), limit('quote', 40, 600), async (req, res) => { const x = await quote(q, req.user, Buy.parse(req.body), false); res.json({ amount: x.amount, full: x.full, nights: x.es.length }); });
shop.post('/orders', need(), limit('order', 15, 600), async (req, res) => {
  const b = Buy.parse(req.body), order = await inTx(async t => {
    const x = await quote(t, req.user, b, true); if (x.amount && !cfg.paystack && prod) throw new Bad(503, 'Card payments are not open yet.');
    await t(`INSERT INTO orders(id,user_id,event_id,tier,amount,upgrade,promo,via,hold_until) VALUES($1,$2,$3,$4,$5,$6,$7,$8::text IS NOT NULL AND NOT $6 AND EXISTS(SELECT 1 FROM events e JOIN users u ON u.id=e.dj_id WHERE e.id=$3 AND u.handle=$8 AND u.id<>$2),now()+interval '15 minutes')`, [x.id, req.user.id, b.event, b.tier, x.amount, b.upgrade, b.promo || null, b.via || null]);
    for (const e of x.es) await t('INSERT INTO seats(order_id,event_id,tier,share) VALUES($1,$2,$3,$4)', [x.id, e.id, b.tier, e.share]); return x;
  });
  // Free orders are confirmed at once. Outside production, without payment keys, paid ones are too.
  if (!order.amount || !cfg.paystack) { await settle(order.id, order.amount, 'ZAR'); return res.json({ done: true }); }
  res.json({ pay: await pay.start(order, req.user.email) });
});
// Give a ticket to a friend by handle, once, before the show starts.
shop.post('/tickets/give', need(), limit('give', 10, 3600), async (req, res) => {
  const b = z.object({ ticket: z.uuid(), handle: z.string().trim().toLowerCase().max(25).transform(x => x.replace(/^@/, '')) }).parse(req.body);
  const out = await inTx(async t => {
    const [k] = await t(`SELECT t.*,e.title,e.status,e.starts_at FROM tickets t JOIN events e ON e.id=t.event_id WHERE t.id=$1 AND t.user_id=$2 AND NOT t.revoked FOR UPDATE OF t`, [b.ticket, req.user.id]); if (!k) throw new Bad(404, 'That ticket is not yours.');
    if (k.status !== 'onsale' || new Date(k.starts_at) < new Date()) throw new Bad(409, 'A ticket can only be given before the show starts.'); if (k.given_at) throw new Bad(409, 'This ticket was given once already.');
    const [u] = await t('SELECT id,name,handle FROM users WHERE handle=$1 AND verified AND NOT banned AND id<>$2 AND NOT EXISTS(SELECT 1 FROM blocks WHERE user_id=users.id AND target_id=$2)', [b.handle, req.user.id]); if (!u) throw new Bad(404, 'Nobody has that name. Check the spelling.');
    if ((await t('SELECT 1 FROM tickets WHERE user_id=$1 AND event_id=$2', [u.id, k.event_id])).length) throw new Bad(409, 'They already have a ticket for this show.');
    await t('UPDATE tickets SET user_id=$2,given_at=now(),seat_session=NULL,seat_until=NULL,play_key=NULL WHERE id=$1', [k.id, u.id]); return { u, k };
  });
  await notify([out.u.id], 'tickets', `${req.user.name} gave you a ${out.k.tier === 'vip' ? 'VIP' : 'standard'} ticket for ${out.k.title}.`, 'me-tickets', { actor: req.user.handle }); await audit(req, 'ticket_given', { ticket: out.k.id, to: out.u.id }); res.json({ ok: true, name: out.u.name });
});
// Marks an order paid once, whatever number of times Paystack repeats the message.
export async function settle(ref, amount, currency, fee = null) {
  if (!z.uuid().safeParse(ref).success) return 'unknown';
  const out = await inTx(async t => {
    const es = await t('SELECT * FROM events WHERE id IN(SELECT event_id FROM seats WHERE order_id=$1) ORDER BY id FOR UPDATE', [ref]), [o] = await t('SELECT * FROM orders WHERE id=$1 FOR UPDATE', [ref]);
    if (!o || !es.length) return { r: 'unknown' };
    if (!['pending', 'expired'].includes(o.status)) return { r: 'done' };
    const due = async why => { await t(`UPDATE orders SET status='refund_due',paid_at=now() WHERE id=$1`, [ref]); if (amount > 0) await t(`INSERT INTO refunds(id,order_id,amount,why) VALUES($1,$2,$3,$4)`, [uuid(), ref, amount, why]); await t(`INSERT INTO audit(user_id,action,detail) VALUES($1,'refund_due',$2)`, [o.user_id, JSON.stringify({ order: ref, why, amount })]); return { r: 'refund_due', user: o.user_id }; };
    if (currency !== 'ZAR' || Number(amount) !== o.amount) return due('wrong amount');
    for (const e of es) {
      if (await taken(t, e, o.tier, ref)) return due('sold out after hold ended');
      if (!['onsale', 'live'].includes(e.status)) return due('show not open'); const [has] = await t('SELECT tier,revoked FROM tickets WHERE user_id=$1 AND event_id=$2', [o.user_id, e.id]);
      if (o.upgrade ? has?.tier !== 'std' || has.revoked : has) return due(o.upgrade ? 'no ticket to upgrade' : 'already has ticket');
    }
    await t(`UPDATE orders SET status='paid',paid_at=now(),fee=$2 WHERE id=$1`, [ref, fee == null ? null : Math.round(Number(fee))]);
    if (o.upgrade) { const [k] = await t(`UPDATE tickets SET tier='vip',play_key=NULL WHERE user_id=$1 AND event_id=$2 RETURNING order_id`, [o.user_id, es[0].id]); await t('UPDATE seats SET counts=false WHERE order_id=$1 AND event_id=$2', [k.order_id, es[0].id]); }
    else for (const e of es) await t('INSERT INTO tickets(id,order_id,user_id,event_id,tier) VALUES($1,$2,$3,$4,$5)', [uuid(), ref, o.user_id, e.id, o.tier]);
    const [u] = await t('SELECT email FROM users WHERE id=$1', [o.user_id]);
    return { r: 'paid', user: o.user_id, up: o.upgrade, first: es.sort((a, b) => a.starts_at - b.starts_at)[0].id, to: u.email, title: es[0].title + (es.length > 1 ? `, ${es.length} nights` : ''), tier: o.tier };
  });
  if (out.r === 'paid') await notify([out.user], 'tickets', out.up ? `You are VIP for ${out.title}.` : `Your ${out.tier === 'vip' ? 'VIP' : 'standard'} ticket for ${out.title} is ready.`, 'me-tickets', { once: 'paid' + ref });
  if (out.r === 'refund_due') { await notify([out.user], 'tickets', 'Your payment arrived but the ticket could not be given. Your money is being refunded.', 'me-receipts', { once: 'due' + ref }); await notify(await admins(), 'team', 'A refund is waiting for you.', 'control-money', { once: 'due' + ref }); }
  if (out.r === 'paid') mail(out.to, `Your ${cfg.name} ticket: ${out.title}`, `You're in. ${out.tier === 'vip' ? 'VIP' : 'Standard'} ticket for ${out.title}.\n\nYour seat is waiting: ${cfg.origin}/#tickets`).catch(() => {});
  return out.r;
}
export async function paystackHook(req, res) {
  if (!Buffer.isBuffer(req.body) || !pay.signed(req.body, req.headers)) return res.sendStatus(401);
  let m; try { m = JSON.parse(req.body); } catch { return res.sendStatus(400); }
  if (/^refund\.(processed|failed)$/.test(m.event)) await refunded(String(m.data?.transaction_reference || m.data?.transaction?.reference || ''), Number(m.data?.amount), m.event === 'refund.processed');
  if (m.event === 'charge.success') {
    // Never trust the message alone: ask Paystack directly what was paid.
    const d = await pay.verify(String(m.data?.reference || ''));
    if (d?.status === 'success') console.log('payment', await settle(d.reference, d.amount, d.currency, d.fees));
  }
  res.sendStatus(200);
}
export async function refunded(order, amount, ok) {
  if (!z.uuid().safeParse(order).success) return; const [x] = await q(`UPDATE refunds SET status=$3 WHERE id=(SELECT id FROM refunds WHERE order_id=$1 AND amount=$2 AND status='sent' ORDER BY created_at LIMIT 1) RETURNING *`, [order, amount, ok ? 'done' : 'failed']); if (!x) return;
  if (ok) { const [o] = await q(`UPDATE orders SET status=CASE WHEN (SELECT sum(amount) FROM refunds WHERE order_id=$1 AND status='done')>=amount THEN 'refunded' ELSE status END WHERE id=$1 RETURNING user_id`, [order]); await notify([o.user_id], 'tickets', `Your refund of R${(amount / 100).toFixed(2)} was sent to your bank.`, 'me-receipts', { once: 'refund' + x.id }); }
  else await notify(await admins(), 'team', 'A refund failed. Open Money to try again.', 'control-money', { once: 'refundfail' + x.id + Date.now() });
}
const PROV = ['Gauteng', 'KwaZulu-Natal', 'Western Cape', 'Eastern Cape', 'Limpopo', 'Mpumalanga', 'North West', 'Free State', 'Northern Cape'];
const HOSTS = ['youtube.com', 'youtu.be', 'soundcloud.com', 'mixcloud.com', 'drive.google.com', 'vimeo.com'];
const demo = z.string().max(400).refine(s => { try { const u = new URL(s), h = u.hostname.replace(/^www\.|^m\./, ''); return u.protocol === 'https:' && !u.username && !u.port && HOSTS.includes(h); } catch { return false; } }, 'Use a YouTube, SoundCloud, Mixcloud, Vimeo or Google Drive link.');
shop.get('/applications/mine', need(), async (req, res) => res.json({ application: await one('SELECT stage_name,status,total,created_at FROM applications WHERE user_id=$1 ORDER BY created_at DESC LIMIT 1', [req.user.id]) || null }));
shop.post('/applications', need(), limit('apply', 5, 3600), async (req, res) => {
  if (!cfg.demos) throw new Bad(403, 'Demos are closed right now.'); const s = (a, b) => z.string().trim().min(a).max(b);
  const b = z.object({ kind: z.enum(['DJ', 'Artist', 'Band']), stage_name: s(2, 40), province: z.enum(PROV), town: s(2, 60), genre: s(2, 40), demo_url: demo.nullish(), demo_file: z.uuid().nullish(), tracklist: s(10, 3000), followers: z.coerce.number().int().min(0).max(1e8), original: z.boolean(), about: s(10, 1000), local: z.literal(true) }).refine(x => !x.demo_url !== !x.demo_file, 'Upload your demo or paste a link.').parse(req.body);
  const r = await inTx(async t => {
    if (b.demo_file && !(await t(`UPDATE uploads SET state='used' WHERE id=$1 AND user_id=$2 AND state='ready' AND kind IS NOT NULL RETURNING id`, [b.demo_file, req.user.id])).length) throw new Bad(400, 'Your upload is not finished. Choose the file again.');
    const x = await t(`INSERT INTO applications(id,user_id,kind,stage_name,province,town,genre,demo_url,tracklist,followers,original,about,demo_file) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13) ON CONFLICT DO NOTHING RETURNING id`,
    [uuid(), req.user.id, b.kind, b.stage_name, b.province, b.town, b.genre, b.demo_url || '', b.tracklist, b.followers, b.original, b.about, b.demo_file || null]);
    if (!x.length) throw new Bad(409, 'Your demo is already being reviewed.'); return x; });
  await audit(req, 'demo_sent'); await notify(await admins(), 'team', `New demo: ${b.stage_name}, ${b.genre}.`, 'control-demos', { once: 'demo' + r[0].id }); res.json({ ok: true });
});
