import * as webpush from 'web-push';
import { cfg } from './config.js';
import { one, q } from './db.js';
import { uuid } from './security.js';
// One place for every notification: saved for the bell, sent at once to open pages, and pushed to phones that allowed it.
// kind decides which switch in Settings turns it off. 'tickets' and 'team' are about money and duties, so they always arrive.
export const sockets = new Map();
export const KINDS = ['activity', 'follows', 'shows', 'posts'];
if (cfg.vapid.pub) webpush.setVapidDetails(cfg.origin.startsWith('https:') ? cfg.origin : 'mailto:dev@example.com', cfg.vapid.pub, cfg.vapid.key);
export async function notify(users, kind, body, link = '', { actor = null, once } = {}) {
  users = [...new Set(users)]; if (!users.length) return 0; body = body.slice(0, 300); let n = 0;
  for (let i = 0; i < users.length; i += 500) {
    const part = users.slice(i, i + 500), ids = part.map(uuid), keys = part.map((_, k) => once || ids[k]);
    const made = await q(`INSERT INTO notices(id,user_id,kind,actor,body,link,once) SELECT x.id,x.u,$4,$5,$6,$7,x.k FROM unnest($1::uuid[],$2::uuid[],$3::text[]) AS x(id,u,k) JOIN users ON users.id=x.u AND NOT users.banned AND coalesce((users.prefs->>$4)::boolean,true) ON CONFLICT DO NOTHING RETURNING id,user_id`, [ids, part, keys, kind, actor, body, link]);
    n += made.length; for (const m of made) for (const s of sockets.get(m.user_id) || []) if (s.readyState === 1) s.send(JSON.stringify({ t: 'notice', id: m.id, kind, actor, body, link }));
    if (cfg.vapid.pub && made.length) phones(made.map(m => m.user_id), body, link).catch(e => console.error('push', e.message));
  }
  return n;
}
async function phones(ids, body, link) {
  const subs = await q('SELECT * FROM push_subs WHERE user_id=ANY($1::uuid[])', [ids]), msg = JSON.stringify({ title: cfg.name, body, link });
  for (let i = 0; i < subs.length; i += 40) await Promise.all(subs.slice(i, i + 40).map(s => webpush.sendNotification({ endpoint: s.endpoint, keys: { p256dh: s.p256dh, auth: s.auth } }, msg, { TTL: 3600, timeout: 8000 }).catch(e => [404, 410].includes(e.statusCode) && q('DELETE FROM push_subs WHERE endpoint=$1', [s.endpoint]))));
}
export const admins = async () => (await q(`SELECT id FROM users WHERE role='admin'`)).map(r => r.id);
export const fansOf = async id => (await q('SELECT user_id FROM follows WHERE target_id=$1', [id])).map(r => r.user_id);
export const holders = async id => (await q('SELECT user_id FROM tickets WHERE event_id=$1 AND NOT revoked', [id])).map(r => r.user_id);
export const unread = async id => (await one('SELECT count(*)::int n FROM notices WHERE user_id=$1 AND NOT seen', [id])).n;
