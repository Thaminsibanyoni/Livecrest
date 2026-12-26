import { cfg } from './config.js';
import { q } from './db.js';
import { restart } from './audio.js';
import { stream } from './integrations.js';
import { cast } from './live.js';
import { notify } from './notify.js';
import { WAIT, finish } from './shows.js';
// Show rescue. Every few seconds the server asks whether each live show is still arriving. When a signal drops, the fans are
// told and keep their place; when it returns, every player starts again by itself. If it stays away, the show ends and
// finish() lists the refunds. A check that fails or gives no clear answer changes nothing, so an outage at the
// video service can never end a show or start a refund on its own.
const miss = new Map(); let busy = false;
const log = (action, id) => q('INSERT INTO audit(user_id,action,detail) VALUES(NULL,$1,$2)', [action, JSON.stringify({ id })]).catch(() => {});
export async function pulse(ask = stream.state, now = Date.now()) {
  if (busy) return; busy = true;
  try {
    const on = await q(`SELECT id,title,dj_id,stream_uid,lost_at,ends_at FROM events WHERE status='live' AND stream_uid IS NOT NULL`); for (const id of miss.keys()) if (!on.some(e => e.id === id)) miss.delete(id);
    await Promise.all(on.map(e => one(e, ask, now).catch(x => console.error('rescue', x.message))));
  } finally { busy = false; }
}
async function one(e, ask, now) {
  const up = await ask(e.stream_uid).catch(() => null); if (up === null) return;
  if (up) {
    miss.delete(e.id); if (!e.lost_at) return;
    const [x] = await q(`UPDATE events SET lost_secs=lost_secs+greatest(0,extract(epoch FROM least($2::timestamptz,ends_at)-greatest(lost_at,starts_at)))::int,lost_at=NULL WHERE id=$1 AND status='live' AND lost_at IS NOT NULL RETURNING id`, [e.id, new Date(now)]);
    if (x) { restart(e.id); cast(e.id, { t: 'back' }); await log('stream_back', e.id); } return;
  }
  if (!e.lost_at) {
    if (!miss.has(e.id)) return void miss.set(e.id, now); // one missed check is not yet a drop
    const at = new Date(miss.get(e.id)), [x] = await q(`UPDATE events SET lost_at=$2 WHERE id=$1 AND status='live' AND lost_at IS NULL RETURNING id`, [e.id, at]); if (!x) return;
    await log('stream_lost', e.id); if (now < +new Date(e.ends_at)) { cast(e.id, { t: 'lost', at }); if (e.dj_id) await notify([e.dj_id], 'team', `The signal for ${e.title} dropped. Start your stream again with the same key. Your fans are waiting.`, 'studio-golive', { once: 'lost' + e.id + +at }); }
    return;
  }
  if (now - new Date(e.lost_at) > WAIT * 1000 || now > +new Date(e.ends_at)) { miss.delete(e.id); await log('stream_gone', e.id); await finish(e.id, null, now); }
}
if (process.env.NODE_ENV !== 'test') setInterval(() => { if (cfg.cf.token) pulse().catch(x => console.error('rescue', x.message)); }, 8000).unref();
