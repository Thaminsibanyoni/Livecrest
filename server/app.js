import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import express from 'express';
import helmet from 'helmet';
import { ZodError } from 'zod';
import { cfg, prod } from './config.js';
import { one, q } from './db.js';
import { limit, sameSite, userOf } from './security.js';
import { auth } from './auth.js';
import { shop, paystackHook } from './shop.js';
import { live, attachChat, tidy } from './live.js';
import compression from 'compression';
import { share } from './share.js';
import { social } from './social.js';
import { loadSettings, tick } from './shows.js';
import { listen } from './audio.js';
import { feed } from './feed.js';
import { fileOrigin, files } from './files.js';
import { money } from './money.js';
import { songs } from './songs.js';
import './rescue.js';
import { admin } from './admin.js';
const app = express(); app.set('trust proxy', cfg.proxies); app.disable('x-powered-by');
const store = fileOrigin() ? [fileOrigin()] : [];
const wsOrigin = cfg.origin.replace(/^http/, 'ws');
app.use(helmet({
  contentSecurityPolicy: { useDefaults: false, directives: { defaultSrc: ["'none'"], scriptSrc: ["'self'"], styleSrc: ["'self'", 'https://fonts.googleapis.com'], fontSrc: ['https://fonts.gstatic.com'], imgSrc: ["'self'", 'data:', 'blob:', 'https://*.cloudflarestream.com'], connectSrc: ["'self'", wsOrigin, 'https://upload.videodelivery.net', 'https://upload.cloudflarestream.com', ...store], workerSrc: ["'self'"], manifestSrc: ["'self'"], mediaSrc: ["'self'", 'blob:', ...store], frameSrc: ['https://*.cloudflarestream.com'], formAction: ["'self'"], baseUri: ["'none'"], frameAncestors: ["'none'"], objectSrc: ["'none'"], ...(prod ? { upgradeInsecureRequests: [] } : {}) } },
  strictTransportSecurity: prod ? { maxAge: 31536000, includeSubDomains: true } : false, referrerPolicy: { policy: 'strict-origin-when-cross-origin' }, crossOriginEmbedderPolicy: false,
}));
app.use((_q, res, next) => { res.setHeader('Permissions-Policy', 'camera=(), microphone=(self), geolocation=(), payment=()'); next(); });
app.get('/healthz', async (_q, res) => { await one('SELECT 1'); res.json({ ok: true }); });
app.post('/hooks/paystack', limit('hook', 600, 60), express.raw({ type: '*/*', limit: '64kb' }), paystackHook);
app.use(listen);
app.get('/tv', (_q, res) => res.redirect('/#tv'));
const api = express.Router(), small = express.json({ limit: '16kb' });
api.use(limit('api', 6000, 60), sameSite, (req, res, next) => req.method === 'POST' && (['/feed', '/settings/photo'].includes(req.path) || req.path.startsWith('/voice/')) ? next() : small(req, res, next), async (req, res, next) => { res.setHeader('Cache-Control', 'no-store'); req.user = await userOf(req); next(); });
api.use('/auth', auth); api.use(songs); api.use(files); api.use(money); api.use('/admin', admin); api.use(shop); api.use(live); api.use(feed); api.use(social);
api.use((_q, res) => res.status(404).json({ error: 'Not found.' }));
app.use('/api', api);
app.use(share);
app.use(compression()); // only for the public files below, never for private answers
app.use(express.static(path.join(path.dirname(fileURLToPath(import.meta.url)), '../public'), { dotfiles: 'ignore', setHeaders: (res, f) => { if (prod) res.setHeader('Cache-Control', /\.(jpg|png)$|vendor/.test(f) ? 'public, max-age=604800' : 'no-cache'); } }));
app.use((_q, res) => res.status(404).type('html').send(`<!DOCTYPE html><html lang="en-ZA"><head><meta charset="utf-8"><title>Page not found</title><meta name="viewport" content="width=device-width,initial-scale=1"><link rel="stylesheet" href="/app.css"></head><body><div class="pad doc"><h1>This page is not here</h1><p>The link may be old, or the show may be over.</p><p><a class="btn" href="/">See the shows</a></p></div></body></html>`));
app.use((e, req, res, _n) => {
  if (e instanceof ZodError) return res.status(400).json({ error: e.issues[0]?.message?.startsWith('Invalid') ? `Check this field: ${e.issues[0].path.join('.') || 'form'}` : e.issues[0]?.message || 'Check the form.' });
  const s = e.status || 500; if (s >= 500) console.error(req.method, req.path, e.message);
  res.status(s).json({ error: s === 500 ? 'Something went wrong on our side.' : e.status && e.type ? 'Request not accepted.' : e.message });
});
export const server = http.createServer(app); server.headersTimeout = 15000; server.requestTimeout = 30000; server.maxHeadersCount = 60;
attachChat(server, cfg.proxies);
await loadSettings();
if (process.env.NODE_ENV !== 'test') setInterval(() => tick().catch(e => console.error('tick', e.message)), 60000).unref();
setInterval(() => { tidy().catch(() => {}); q('DELETE FROM sessions WHERE expires_at<now()').catch(() => {}); q('DELETE FROM mail_tokens WHERE expires_at<now()').catch(() => {}); }, 36e5).unref();
