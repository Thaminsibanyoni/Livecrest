import { cfg } from './config.js';
import { inTx, one, q } from './db.js';
import { stream } from './integrations.js';
import { fansOf, holders, notify } from './notify.js';
import { Bad, seal, uuid } from './security.js';
// Everything that happens to a show passes through here, so tickets, streams and notifications always stay in step.
const when = d => new Intl.DateTimeFormat('en-ZA', { timeZone: 'Africa/Johannesburg', weekday: 'long', day: 'numeric', month: 'long', hour: '2-digit', minute: '2-digit', hour12: false }).format(new Date(d));
export async function setStatus(id, to, dj) {
  const from = { onsale: 'draft', live: 'onsale', ended: 'live' }[to];
  const rows = await q(`UPDATE events SET status=$2 WHERE status=$3 AND ($4::uuid IS NULL OR dj_id=$4) AND (id=$1 OR ($2='onsale' AND series=(SELECT series FROM events WHERE id=$1))) RETURNING *`, [id, to, from, dj || null]);
  if (!rows.length) throw new Bad(409, 'That step is not possible now.'); const e = rows.sort((a, b) => a.starts_at - b.starts_at)[0];
  if (to === 'onsale' && e.dj_id) await notify(await fansOf(e.dj_id), 'shows', `${e.dj_name} booked ${rows.length > 1 ? `a weekly night: ${e.title}` : e.title}, from ${when(e.starts_at)}.`, 'show-' + e.id, { once: 'sale' + (e.series || e.id) });
  if (to === 'live') { const h = await holders(e.id), f = e.dj_id ? (await fansOf(e.dj_id)).filter(x => !h.includes(x)) : []; await notify(h, 'tickets', `${e.title} is live now. Your place is open.`, 'live-' + e.id, { once: 'live' + e.id }); await notify(f, 'shows', `${e.dj_name} is live now with ${e.title}.`, 'show-' + e.id, { once: 'live' + e.id }); }
  return e;
}
export async function cancelShow(id) {
  const out = await inTx(async t => {
    const [e] = await t(`UPDATE events SET status='cancelled' WHERE id=$1 AND status IN('draft','onsale','live') RETURNING *`, [id]); if (!e) throw new Bad(409, 'This show cannot be cancelled now.');
    const seats = await t(`SELECT s.order_id,s.share,o.user_id FROM seats s JOIN orders o ON o.id=s.order_id WHERE s.event_id=$1 AND o.status='paid'`, [id]);
    for (const s of seats) if (s.share > 0) await t(`INSERT INTO refunds(id,order_id,event_id,amount,why) VALUES($1,$2,$3,$4,'show cancelled') ON CONFLICT DO NOTHING`, [uuid(), s.order_id, id, s.share]);
    await t(`UPDATE orders SET status='expired' WHERE status='pending' AND id IN(SELECT order_id FROM seats WHERE event_id=$1)`, [id]);
    const held = await t('UPDATE tickets SET revoked=true,play_key=NULL WHERE event_id=$1 AND NOT revoked RETURNING user_id', [id]); return { e, held: held.map(r => r.user_id), owed: seats.filter(s => s.share > 0).map(s => s.user_id) };
  });
  await notify(out.held, 'tickets', `${out.e.title} on ${when(out.e.starts_at)} was cancelled.${out.owed.length ? ' Money you paid for it is being refunded.' : ''}`, 'me-receipts', { once: 'cancel' + id });
  if (out.e.dj_id) await notify([out.e.dj_id], 'team', `${out.e.title} on ${when(out.e.starts_at)} was cancelled.`, 'studio-shows', { once: 'cancelled' + id }); return out.owed.length;
}
// The stream for a show is made the first time it is needed.
export async function ensureStream(e) {
  if (e.stream_uid) return e; if (!cfg.cf.account || !cfg.cf.token) throw new Bad(503, 'Live video is not switched on yet. The team must add the Cloudflare settings.');
  const r = await stream.create(e.title), [x] = await q('UPDATE events SET stream_uid=$2,stream_secret=$3 WHERE id=$1 AND stream_uid IS NULL RETURNING *', [e.id, r.uid, seal(JSON.stringify({ server: r.rtmps.url, key: r.rtmps.streamKey }))]);
  return x || await one('SELECT * FROM events WHERE id=$1', [e.id]);
}
export async function clipReady(p) {
  const v = await stream.video(p.clip_uid); if (v?.status?.state === 'error') { await q('DELETE FROM posts WHERE id=$1', [p.id]); throw new Bad(400, 'That video could not be read. Try an MP4 from your phone.'); }
  if (!v?.readyToStream) return false; const [x] = await q('UPDATE posts SET ready=true,created_at=now() WHERE id=$1 AND NOT ready RETURNING *', [p.id]);
  if (x) await notify(await fansOf(x.user_id), 'posts', `${x.author} posted a clip.`, 'post-' + x.id, { once: 'post' + x.id }); return true;
}
// Runs every minute: reminders, shows that ran out, clips still being prepared, and cleaning up.
export async function tick() {
  for (const e of await q(`UPDATE events SET reminded=true WHERE status='onsale' AND NOT reminded AND starts_at BETWEEN now() AND now()+interval '1 hour' RETURNING *`)) { await notify(await holders(e.id), 'tickets', `${e.title} starts at ${when(e.starts_at).slice(-5)}. Get your speakers ready.`, 'live-' + e.id, { once: 'soon' + e.id }); if (e.dj_id) await notify([e.dj_id], 'team', `${e.title} starts within the hour. Test your sound now.`, 'studio-golive', { once: 'soondj' + e.id }); }
  await q(`UPDATE events SET status='ended' WHERE status IN('live','onsale') AND ends_at<now()-interval '30 minutes'`);
  if (cfg.cf.token) for (const p of await q('SELECT * FROM posts WHERE NOT ready AND clip_uid IS NOT NULL AND NOT hidden LIMIT 20')) await clipReady(p).catch(() => {});
  await q(`DELETE FROM posts WHERE NOT ready AND created_at<now()-interval '1 day'`); await q(`DELETE FROM notices WHERE created_at<now()-interval '60 days'`);
}
export async function loadSettings() { for (const r of await q('SELECT * FROM settings')) if (['djShare', 'passOff', 'stdMin', 'stdHour', 'vipMin', 'vipHour', 'notice', 'demos'].includes(r.key)) cfg[r.key] = r.value; }
