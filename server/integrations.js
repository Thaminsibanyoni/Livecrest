import crypto from 'node:crypto';
import { cfg, prod } from './config.js';
import { Bad, same } from './security.js';
async function call(url, key, body) {
  const r = await fetch(url, { method: body ? 'POST' : 'GET', headers: { Authorization: `Bearer ${key}`, 'Content-Type': 'application/json' }, body: body && JSON.stringify(body), signal: AbortSignal.timeout(12000) });
  const j = await r.json().catch(() => ({}));
  if (!r.ok) { console.error('upstream', new URL(url).host, r.status); throw new Bad(502, 'A partner service did not answer. Try again.'); }
  return j;
}
export async function mail(to, subject, text) {
  if (!cfg.resend) { if (!prod && process.env.NODE_ENV !== 'test') console.log(`\n[mail to ${to}] ${subject}\n${text}\n`); return; }
  await call('https://api.resend.com/emails', cfg.resend, { from: cfg.mailFrom, to: [to], subject, text });
}
export const pay = {
  start: async (order, email) => (await call('https://api.paystack.co/transaction/initialize', cfg.paystack, { email, amount: order.amount, currency: 'ZAR', reference: order.id, callback_url: cfg.origin + '/#tickets' })).data.authorization_url,
  verify: async ref => (await call('https://api.paystack.co/transaction/verify/' + encodeURIComponent(ref), cfg.paystack)).data,
  refund: async (order, amount) => (await call('https://api.paystack.co/refund', cfg.paystack, { transaction: order, amount })).data,
  // Supports the current Paystack-Signature header and, when no signing secret is set, the older one.
  signed(raw, h) {
    const mac = (k, d) => crypto.createHmac('sha512', k).update(d).digest('hex');
    if (cfg.paystackHook) {
      const parts = String(h['paystack-signature'] || '').split(',').map(s => s.trim());
      const t = parts.find(s => s.startsWith('t='))?.slice(2);
      if (!/^\d{9,11}$/.test(t || '') || Math.abs(Date.now() / 1000 - t) > 300) return false;
      const want = mac(cfg.paystackHook, Buffer.concat([Buffer.from(t + '.'), raw]));
      return parts.filter(s => s.startsWith('v1=')).some(s => same(s.slice(s.lastIndexOf(':') + 1), want));
    }
    return !!cfg.paystack && same(h['x-paystack-signature'] || '', mac(cfg.paystack, raw));
  },
};
const b64 = o => Buffer.from(JSON.stringify(o)).toString('base64url');
export const stream = {
  ready: () => !!(cfg.cf.customer && cfg.cf.kid && cfg.cf.pem),
  create: async name => (await call(`https://api.cloudflare.com/client/v4/accounts/${cfg.cf.account}/stream/live_inputs`, cfg.cf.token, { meta: { name }, recording: { mode: 'automatic', requireSignedURLs: true, timeoutSeconds: 30 } })).result,
  video: async uid => (await call(`https://api.cloudflare.com/client/v4/accounts/${cfg.cf.account}/stream/${encodeURIComponent(uid)}`, cfg.cf.token)).result,
  signal: async uid => await stream.state(uid) === true,
  // true: arriving, false: known to be gone, null: no clear answer.
  state: async uid => { const x = (await call(`https://api.cloudflare.com/client/v4/accounts/${cfg.cf.account}/stream/live_inputs/${encodeURIComponent(uid)}`, cfg.cf.token)).result?.status, s = typeof x === 'string' ? x : x?.current?.state; return ['connected', 'reconnected'].includes(s) ? true : ['reconnecting', 'client_disconnect', 'ttl_exceeded', 'failed_to_connect', 'failed_to_reconnect'].includes(s) ? false : null; },
  upload: async creator => (await call(`https://api.cloudflare.com/client/v4/accounts/${cfg.cf.account}/stream/direct_upload`, cfg.cf.token, { maxDurationSeconds: 90, requireSignedURLs: true, creator })).result,
  // Signed, expiring link. The raw stream id never reaches a browser.
  sign(uid, secs) {
    const d = b64({ alg: 'RS256', kid: cfg.cf.kid }) + '.' + b64({ sub: uid, kid: cfg.cf.kid, exp: Math.floor(Date.now() / 1000) + secs });
    return `https://customer-${cfg.cf.customer}.cloudflarestream.com/${d}.${crypto.sign('RSA-SHA256', Buffer.from(d), Buffer.from(cfg.cf.pem, 'base64').toString()).toString('base64url')}`;
  },
  url: uid => stream.sign(uid, 3600) + '/iframe?autoplay=true&letterboxColor=transparent',
  feed: uid => stream.sign(uid, 43200) + '/manifest/video.m3u8', // used only by our own server to take out the sound
};
