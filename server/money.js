import { Router } from 'express';
import { z } from 'zod';
import { cfg } from './config.js';
import { one, q } from './db.js';
import { Bad, audit, need, open, seal } from './security.js';
import { notify } from './notify.js';
// Money. Only the Super Admin sees or approves payouts. Every sale and refund is written by the database into an
// append-only ledger (see schema.sql). A performer gets dj_share (65% by default) of each ticket amount after refunds;
// Livecrest keeps the rest, out of which card fees are paid. This file never sends money: the Super Admin makes the
// bank transfer and records the bank reference it gets back.
export const money = Router();
const mask = s => '•••• ' + String(s).slice(-4);
const csv = v => { const s = v == null ? '' : String(v); const f = /^[=+\-@]/.test(s) ? "'" + s : s; return /[",\n]/.test(f) ? '"' + f.replace(/"/g, '""') + '"' : f; };
const hold = () => cfg.payout.holdDays * 864e5;

// The Money screen. Figures come from the ledger, so they agree with the statements and the export.
money.get('/admin/money', need('admin'), async (_r, res) => {
  const sums = await one(`SELECT coalesce(sum(gross) FILTER(WHERE kind='sale'),0)::int AS sold,
    coalesce(-sum(gross) FILTER(WHERE kind='refund'),0)::int AS refunded,
    coalesce(sum(performer) FILTER(WHERE kind IN('sale','refund')),0)::int AS performers,
    coalesce(sum(platform) FILTER(WHERE kind IN('sale','refund')),0)::int AS livecrest_before_fees,
    coalesce(-sum(platform) FILTER(WHERE kind='fee'),0)::int AS card_fees FROM ledger`);
  const shows = await q(`SELECT e.id,e.title,e.dj_name,e.status,e.ends_at,coalesce(e.dj_share,0.65)::real AS share,
    coalesce(sum(l.gross) FILTER(WHERE l.kind IN('sale','refund')),0)::int AS gross,
    coalesce(sum(l.performer) FILTER(WHERE l.kind IN('sale','refund')),0)::int AS performer,
    coalesce(sum(l.platform) FILTER(WHERE l.kind IN('sale','refund')),0)::int AS platform,
    p.id AS payout_id, p.status AS payout_status, p.amount AS payout_amount, p.bank_ref, p.note AS payout_note, p.approved_by, p.second_by,
    a.name AS approver_name, s.name AS second_name,
    (SELECT count(*)::int FROM refunds r WHERE r.event_id=e.id AND r.status IN('due','sent')) AS open_refunds,
    EXISTS(SELECT 1 FROM payout_accounts pa WHERE pa.user_id=e.dj_id) AS has_account
    FROM events e LEFT JOIN ledger l ON l.event_id=e.id LEFT JOIN payouts p ON p.event_id=e.id
    LEFT JOIN users a ON a.id=p.approved_by LEFT JOIN users s ON s.id=p.second_by
    WHERE e.ends_at > now()-interval '60 days' OR e.status IN('onsale','live')
    GROUP BY e.id,p.id,a.name,s.name ORDER BY e.ends_at DESC LIMIT 200`);
  // Reconciliation: paid orders against the ledger, and refunds against the ledger. A difference means something to look at.
  const recon = await one(`SELECT (SELECT count(*)::int FROM orders WHERE status IN('paid','refunded')) AS paid_orders,
    (SELECT coalesce(sum(amount),0)::int FROM orders WHERE status IN('paid','refunded')) AS paid_amount,
    (SELECT coalesce(sum(amount),0)::int FROM refunds WHERE event_id IS NOT NULL) AS refunds_due_to_shows,
    (SELECT coalesce(sum(amount),0)::int FROM refunds WHERE event_id IS NOT NULL AND status='done') AS refunds_done,
    (SELECT coalesce(sum(gross),0)::int FROM ledger WHERE kind='sale') AS ledger_sales,
    (SELECT coalesce(-sum(gross),0)::int FROM ledger WHERE kind='refund') AS ledger_refunds,
    (SELECT count(*)::int FROM orders o WHERE o.status='paid' AND NOT EXISTS(SELECT 1 FROM ledger l WHERE l.order_id=o.id AND l.kind='sale') AND EXISTS(SELECT 1 FROM seats WHERE order_id=o.id)) AS unrecorded_orders`);
  const refunds = await q(`SELECT r.id,r.amount,r.why,r.status,r.created_at,u.email,e.title FROM refunds r JOIN orders o ON o.id=r.order_id JOIN users u ON u.id=o.user_id LEFT JOIN events e ON e.id=r.event_id WHERE r.status<>'done' ORDER BY r.created_at LIMIT 200`);
  const ledger = await q(`SELECT id,ref,kind,gross,performer,platform,note,created_at FROM ledger ORDER BY id DESC LIMIT 60`);
  res.json({ sums, shows, recon, refunds, ledger, policy: { holdDays: cfg.payout.holdDays, secondAbove: cfg.payout.secondAbove, djShare: cfg.djShare } });
});

// The full ledger as CSV for the accountant. Every download is logged.
money.get('/admin/money/export', need('admin'), async (req, res) => {
  const rows = await q(`SELECT l.id,l.created_at,l.kind,l.ref,e.title AS show,l.gross,l.performer,l.platform,l.note FROM ledger l LEFT JOIN events e ON e.id=l.event_id ORDER BY l.id`);
  await audit(req, 'ledger_exported', { rows: rows.length });
  const head = ['Entry', 'Date', 'Type', 'Reference', 'Show', 'Gross (cents)', 'Performer (cents)', 'Livecrest (cents)', 'Note'];
  res.type('text/csv').set('Content-Disposition', 'attachment; filename="livecrest-ledger.csv"').send('\uFEFF' + [head, ...rows.map(r => [r.id, r.created_at.toISOString(), r.kind, r.ref, r.show, r.gross, r.performer, r.platform, r.note])].map(r => r.map(csv).join(',')).join('\n') + '\n');
});

// Bank details the Super Admin may reveal to make a transfer. Each reveal is logged.
money.get('/admin/payout/:id/account', need('admin'), async (req, res) => {
  const id = z.uuid().parse(req.params.id), [r] = await q(`SELECT pa.holder,pa.bank,pa.account_enc,pa.updated_at FROM payouts p JOIN events e ON e.id=p.event_id JOIN payout_accounts pa ON pa.user_id=e.dj_id WHERE p.id=$1 AND p.status='approved'`, [id]);
  if (!r) throw new Bad(409, 'Bank details can be shown only for an approved payout.');
  await audit(req, 'bank_details_shown', { payout: id }); res.json({ holder: r.holder, bank: r.bank, account: open(r.account_enc), updated: r.updated_at });
});

const row = async id => {
  const p = await one(`SELECT p.*,e.ends_at,e.title,e.dj_id,(SELECT coalesce(sum(l.performer),0)::int FROM ledger l WHERE l.event_id=p.event_id AND l.kind IN('sale','refund')) AS due,
    (SELECT count(*)::int FROM refunds r WHERE r.event_id=p.event_id AND r.status IN('due','sent')) AS open_refunds,
    EXISTS(SELECT 1 FROM payout_accounts pa WHERE pa.user_id=e.dj_id) AS has_account
    FROM payouts p JOIN events e ON e.id=p.event_id WHERE p.id=$1`, [id]);
  if (!p) throw new Bad(404, 'Payout not found.'); return p;
};

// Approve: the amount is fixed here. Above the second-approval line, a different Super Admin must also approve.
money.post('/admin/payout/approve', need('admin'), async (req, res) => {
  const p = await row(z.uuid().parse(req.body?.id));
  if (!['waiting', 'needs_second', 'failed'].includes(p.status)) throw new Bad(409, 'This payout cannot be approved now.');
  if (p.status === 'needs_second' && p.approved_by === req.user.id) throw new Bad(409, 'A second Super Admin must approve this payout.');
  if (new Date(p.ends_at).getTime() + hold() > Date.now()) throw new Bad(409, `This show is held for ${cfg.payout.holdDays} days after it ends.`);
  if (p.open_refunds) throw new Bad(409, 'Refunds for this show are still open. Finish them first.');
  if (!p.has_account) throw new Bad(409, 'The performer has not added bank details yet.');
  if (p.due <= 0) throw new Bad(409, 'Nothing is due for this show.');
  const big = p.due >= cfg.payout.secondAbove;
  if (p.status === 'needs_second') {
    if (p.due !== p.amount) throw new Bad(409, 'The amount changed since the first approval. Start again.');
    await q(`UPDATE payouts SET status='approved',second_by=$2,updated_at=now() WHERE id=$1 AND status='needs_second' AND approved_by<>$2`, [p.id, req.user.id]);
  } else {
    await q(`UPDATE payouts SET status=$2,amount=$3,approved_by=$4,approved_at=now(),second_by=NULL,note='',updated_at=now() WHERE id=$1 AND status IN('waiting','failed')`, [p.id, big ? 'needs_second' : 'approved', p.due, req.user.id]);
  }
  await audit(req, 'payout_approved', { payout: p.id, amount: p.due, second: p.status === 'needs_second' });
  res.json({ ok: true, status: big && p.status !== 'needs_second' ? 'needs_second' : 'approved' });
});

// Marked paid only after the transfer is made. The bank reference must be unique, so one transfer cannot be recorded twice.
money.post('/admin/payout/paid', need('admin'), async (req, res) => {
  const b = z.object({ id: z.uuid(), bank_ref: z.string().trim().min(3).max(60) }).parse(req.body);
  const [x] = await q(`UPDATE payouts SET status='paid',paid_at=now(),bank_ref=$2,updated_at=now() WHERE id=$1 AND status='approved' RETURNING event_id,amount`, [b.id, b.bank_ref]).catch(e => { if (e.code === '23505') throw new Bad(409, 'That bank reference was used already.'); throw e; });
  if (!x) throw new Bad(409, 'Only an approved payout can be marked paid.');
  await q('UPDATE events SET paid_out_at=now() WHERE id=$1', [x.event_id]);
  const e = await one('SELECT dj_id,title FROM events WHERE id=$1', [x.event_id]);
  if (e?.dj_id) await notify([e.dj_id], 'team', `Your payout for ${e.title} was sent.`, 'studio-earnings', { once: 'payout' + x.event_id });
  await audit(req, 'payout_paid', { payout: b.id, amount: x.amount }); res.json({ ok: true });
});
money.post('/admin/payout/fail', need('admin'), async (req, res) => {
  const b = z.object({ id: z.uuid(), reason: z.string().trim().min(3).max(200) }).parse(req.body);
  const [x] = await q(`UPDATE payouts SET status='failed',note=$2,updated_at=now() WHERE id=$1 AND status='approved' RETURNING id`, [b.id, b.reason]);
  if (!x) throw new Bad(409, 'Only an approved payout can be marked failed.');
  await audit(req, 'payout_failed', { payout: b.id }); res.json({ ok: true });
});
money.post('/admin/payout/reject', need('admin'), async (req, res) => {
  const b = z.object({ id: z.uuid(), reason: z.string().trim().min(3).max(200) }).parse(req.body);
  const [x] = await q(`UPDATE payouts SET status='rejected',note=$2,updated_at=now() WHERE id=$1 AND status IN('waiting','needs_second','failed') RETURNING id`, [b.id, b.reason]);
  if (!x) throw new Bad(409, 'This payout cannot be rejected now.');
  await audit(req, 'payout_rejected', { payout: b.id }); res.json({ ok: true });
});

// Performers: their statement per show and their bank details. The full account number is stored encrypted and never shown again.
money.get('/studio/money', need('dj'), async (req, res) => {
  const shows = await q(`SELECT e.id,e.title,e.ends_at,e.status,coalesce(sum(l.performer) FILTER(WHERE l.kind IN('sale','refund')),0)::int AS earned,
    coalesce(sum(l.gross) FILTER(WHERE l.kind IN('sale','refund')),0)::int AS sold, p.status AS payout_status, p.paid_at
    FROM events e LEFT JOIN ledger l ON l.event_id=e.id LEFT JOIN payouts p ON p.event_id=e.id
    WHERE e.dj_id=$1 AND e.ends_at > now()-interval '90 days' GROUP BY e.id,p.id ORDER BY e.ends_at DESC LIMIT 100`, [req.user.id]);
  res.json({ shows, share: cfg.djShare, account: await one('SELECT holder,bank,masked,updated_at FROM payout_accounts WHERE user_id=$1', [req.user.id]) });
});
money.post('/studio/payout-account', need('dj'), async (req, res) => {
  const b = z.object({ holder: z.string().trim().min(2).max(80), bank: z.string().trim().min(2).max(60), account: z.string().trim().regex(/^\d{6,16}$/, 'Enter the account number, digits only.') }).parse(req.body);
  if (await one(`SELECT 1 FROM payouts p JOIN events e ON e.id=p.event_id WHERE e.dj_id=$1 AND p.status IN('approved','needs_second')`, [req.user.id])) throw new Bad(409, 'You cannot change bank details while a payout is being approved.');
  await q(`INSERT INTO payout_accounts(user_id,holder,bank,account_enc,masked) VALUES($1,$2,$3,$4,$5) ON CONFLICT(user_id) DO UPDATE SET holder=$2,bank=$3,account_enc=$4,masked=$5,updated_at=now()`, [req.user.id, b.holder, b.bank, seal(b.account), mask(b.account)]);
  await notify([req.user.id], 'team', 'Your payout bank details were saved. If this was not you, tell us now.', 'studio-earnings', { once: 'bank' + Date.now() });
  await audit(req, 'payout_account_saved', {}); res.json({ ok: true, masked: mask(b.account) });
});
