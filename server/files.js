import crypto from 'node:crypto';
import { Router } from 'express';
import { AwsClient } from 'aws4fetch';
import { z } from 'zod';
import { cfg } from './config.js';
import { one, q } from './db.js';
import { Bad, audit, limit, need, uuid } from './security.js';
// Demo files. They go straight from the performer's phone to private storage in small pieces, so a bad connection only repeats
// one piece. Links are signed and short-lived, a file is checked before it counts, and only its owner's application can use it.
export const PART = 8 * 2 ** 20, MAX = 1.5 * 2 ** 30, TOTAL = 40 * 2 ** 30;
const s = cfg.s3; let ok = false, client; export const uploads = { get ready() { return ok; }, set ready(v) { ok = v; } };
export const base = () => { const u = new URL(s.endpoint); return s.path ? `${u.origin}/${s.bucket}` : `${u.protocol}//${s.bucket}.${u.host}`; };
export const fileOrigin = () => s.endpoint && s.bucket ? new URL(base()).origin : null;
const aws = () => client ||= new AwsClient({ accessKeyId: s.id, secretAccessKey: s.secret, service: 's3', region: s.region || 'auto', retries: 2 });
async function s3(path, o = {}) { const r = await aws().fetch(base() + path, { ...o, signal: AbortSignal.timeout(30000) }); if (!r.ok) { const t = await r.text(); throw Error(`storage ${o.method || 'GET'} ${r.status} ${/<Code>(\w+)/.exec(t)?.[1] || ''}`); } return r; }
const sign = async (path, method, secs, extra = {}) => { const u = new URL(base() + path); for (const [k, v] of Object.entries({ ...extra, 'X-Amz-Expires': secs })) u.searchParams.set(k, v); return (await aws().sign(u, { method, aws: { signQuery: true } })).url; };
const tag = (x, t) => new RegExp(`<${t}>([^<]*)</${t}>`).exec(x)?.[1];
const begin = async (key, type) => tag(await (await s3(`/${key}?uploads`, { method: 'POST', headers: { 'Content-Type': type } })).text(), 'UploadId');
const partUrl = (f, n) => sign(`/${f.key}`, 'PUT', 3600, { partNumber: n, uploadId: f.upload });
async function join(f) {
  const id = encodeURIComponent(f.upload), parts = [...(await (await s3(`/${f.key}?uploadId=${id}`)).text()).matchAll(/<Part>(.*?)<\/Part>/gs)].map(m => ({ n: Number(tag(m[1], 'PartNumber')), e: tag(m[1], 'ETag'), size: Number(tag(m[1], 'Size')) })).sort((a, b) => a.n - b.n), want = Math.ceil(f.size / PART);
  if (parts.length !== want || parts.reduce((a, p) => a + p.size, 0) !== Number(f.size)) throw new Bad(409, 'Some of the file did not arrive. Choose it again.');
  const t = await (await s3(`/${f.key}?uploadId=${id}`, { method: 'POST', body: `<CompleteMultipartUpload>${parts.map(p => `<Part><PartNumber>${p.n}</PartNumber><ETag>${p.e}</ETag></Part>`).join('')}</CompleteMultipartUpload>` })).text(); if (/<Error>/.test(t)) throw Error('storage join ' + tag(t, 'Code'));
}
// The first bytes decide what a file is, not its name.
export function kindOf(b) {
  const a = (x, y) => b.subarray(x, y).toString('latin1');
  if (a(4, 8) === 'ftyp') return a(8, 11) === 'M4A' ? 'audio/mp4' : a(8, 10) === 'qt' ? 'video/quicktime' : 'video/mp4';
  if (b.length > 4 && b.readUInt32BE(0) === 0x1a45dfa3) return 'video/webm'; if (a(0, 3) === 'ID3' || b[0] === 0xff && (b[1] & 0xe0) === 0xe0) return 'audio/mpeg';
  if (a(0, 4) === 'RIFF' && a(8, 12) === 'WAVE') return 'audio/wav'; if (a(0, 4) === 'OggS') return 'audio/ogg'; if (a(0, 4) === 'fLaC') return 'audio/flac'; return null;
}
const head = async f => Buffer.from(await (await s3(`/${f.key}`, { headers: { Range: 'bytes=0-63' } })).arrayBuffer()).subarray(0, 64);
export async function drop(f) { try { if (f.state === 'open') await s3(`/${f.key}?uploadId=${encodeURIComponent(f.upload)}`, { method: 'DELETE' }); else await s3('/' + f.key, { method: 'DELETE' }); } catch (e) { if (!/404/.test(e.message)) throw e; } await q('DELETE FROM uploads WHERE id=$1', [f.id]); }
export const files = Router();
const mine = async (req, state) => { const f = await one('SELECT * FROM uploads WHERE id=$1 AND user_id=$2 AND state=$3', [z.uuid().parse(req.body?.id), req.user.id, state]); if (!f) throw new Bad(404, 'That upload has ended. Choose the file again.'); return f; };
files.post('/demo/start', need(), limit('demoup', 12, 3600), async (req, res) => {
  if (!ok) throw new Bad(503, 'Uploads are not open right now. Paste a link instead.'); if (!cfg.demos) throw new Bad(403, 'Demos are closed right now.');
  const b = z.object({ size: z.number().int().min(1000, 'That file is empty.').max(MAX, 'That file is over 1.5 GB. Record it in 720p or paste a link.') }).parse(req.body);
  for (const f of await q(`SELECT * FROM uploads WHERE user_id=$1 AND state<>'used'`, [req.user.id])) await drop(f);
  if (Number((await one('SELECT coalesce(sum(size),0) AS n FROM uploads')).n) + b.size > TOTAL) throw new Bad(503, 'Our storage is full right now. Paste a link instead.');
  const id = uuid(), key = 'demos/' + id, up = await begin(key, 'application/octet-stream'); await q('INSERT INTO uploads(id,user_id,key,upload,size) VALUES($1,$2,$3,$4,$5)', [id, req.user.id, key, up, b.size]); res.json({ id, part: PART });
});
files.post('/demo/parts', need(), limit('demoparts', 600, 3600), async (req, res) => { const f = await mine(req, 'open'), n = z.array(z.number().int().min(1).max(Math.ceil(f.size / PART))).min(1).max(10).parse(req.body.n); res.json({ urls: await Promise.all(n.map(x => partUrl(f, x))) }); });
files.post('/demo/done', need(), limit('demodone', 30, 3600), async (req, res) => {
  const f = await mine(req, 'open'); await join(f); await q(`UPDATE uploads SET state='ready' WHERE id=$1`, [f.id]); f.state = 'ready';
  const kind = kindOf(await head(f)); if (!kind) { await drop(f); throw new Bad(400, 'That is not a video or sound file we can play. Use MP4, MOV, MP3 or WAV.'); } await q('UPDATE uploads SET kind=$2 WHERE id=$1', [f.id, kind]); res.json({ ok: true });
});
files.get('/admin/demo/:id', need('admin'), async (req, res) => { const f = await one('SELECT u.* FROM uploads u JOIN applications a ON a.demo_file=u.id WHERE a.id=$1', [z.uuid().parse(req.params.id)]); if (!f) throw new Bad(404, 'This file was deleted.'); res.redirect(await sign('/' + f.key, 'GET', 7200, { 'response-content-type': f.kind, 'response-content-disposition': 'inline' })); });
// Files nobody sent are deleted after two days, and demos 60 days after they were sent, once they are reviewed.
export async function sweep() { if (!ok) return; for (const f of await q(`SELECT u.* FROM uploads u LEFT JOIN applications a ON a.demo_file=u.id WHERE a.id IS NULL AND (u.created_at<now()-interval '2 days' OR u.state='used') OR a.status<>'pending' AND a.created_at<now()-interval '60 days' LIMIT 50`)) await drop(f).catch(e => console.error('sweep', e.message)); }
// At start the storage is tried for real, with a small file and with the browser rule. Uploads open only when all of it works.
export async function check() {
  const cors = `<CORSConfiguration><CORSRule><AllowedOrigin>${cfg.origin}</AllowedOrigin><AllowedMethod>PUT</AllowedMethod><AllowedHeader>*</AllowedHeader><MaxAgeSeconds>3600</MaxAgeSeconds></CORSRule></CORSConfiguration>`;
  await s3('/?cors', { method: 'PUT', body: cors, headers: { 'Content-MD5': crypto.createHash('md5').update(cors).digest('base64'), 'Content-Type': 'application/xml' } });
  const f = { key: 'check/' + uuid(), size: 2000, state: 'ready' }, data = Buffer.alloc(2000); data.write('ftypisom', 4, 'latin1'); f.upload = await begin(f.key, 'application/octet-stream'); const u = await partUrl(f, 1);
  const pre = await fetch(u, { method: 'OPTIONS', headers: { Origin: cfg.origin, 'Access-Control-Request-Method': 'PUT' } }), a = pre.headers.get('access-control-allow-origin'); if (![cfg.origin, '*'].includes(a)) throw Error('browser rule not active: ' + pre.status);
  const p = await fetch(u, { method: 'PUT', body: data }); if (!p.ok) throw Error('piece ' + p.status); await join(f); if (kindOf(await head(f)) !== 'video/mp4') throw Error('read back');
  const g = await fetch(await sign('/' + f.key, 'GET', 60, { 'response-content-type': 'video/mp4' })); if (g.headers.get('content-type') !== 'video/mp4') throw Error('play link ' + g.status); await s3('/' + f.key, { method: 'DELETE' }); ok = true;
}
if (process.env.NODE_ENV !== 'test' && s.endpoint && s.bucket && s.id) (async () => { for (let i = 0; i < 6 && !ok; i++) { try { await check(); console.log('demo uploads are open'); } catch (e) { console.error('demo uploads', e.message); await new Promise(z => setTimeout(z, 15000)); } } })();
setInterval(() => sweep().catch(e => console.error('sweep', e.message)), 36e5).unref();
