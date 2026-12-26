import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Router } from 'express';
import { one, q } from './db.js';
import { stream } from './integrations.js';
import { Bad, allow, same, sha, token } from './security.js';
// Sound-only feed for standard tickets. The server takes the sound out of the performer's stream and serves only that,
// (copied bit for bit, never compressed a second time), so a standard ticket never receives anything that contains the video.
export const jobs = new Map();
export let ffmpeg = false;
try { const p = spawn(process.env.FFMPEG_PATH || 'ffmpeg', ['-version'], { stdio: 'ignore' }); p.on('error', () => {}); p.on('close', c => { ffmpeg = c === 0; if (!ffmpeg) console.error('ffmpeg is missing: standard tickets will have no sound'); }); } catch {}
export function pipe(url, dir) {
  return spawn(process.env.FFMPEG_PATH || 'ffmpeg', ['-hide_banner', '-loglevel', 'error', '-nostdin', '-reconnect', '1', '-reconnect_streamed', '1', '-reconnect_delay_max', '5', '-i', url,
    '-map', '0:a:0', '-vn', '-sn', '-dn', '-map_metadata', '-1', '-c:a', 'copy', '-f', 'hls', '-hls_time', '4', '-hls_list_size', '8', '-hls_delete_threshold', '4',
    '-hls_flags', 'delete_segments+omit_endlist+temp_file', '-hls_start_number_source', 'epoch', '-hls_segment_filename', path.join(dir, 's%d.ts'), path.join(dir, 'index.m3u8')], { stdio: ['ignore', 'ignore', 'pipe'] });
}
export function start(id, url) {
  if (jobs.has(id) || jobs.size >= 12) return;
  const j = { dir: fs.mkdtempSync(path.join(os.tmpdir(), 'sound-')), tries: 0 }; jobs.set(id, j);
  const go = () => { if (jobs.get(id) !== j) return; const t = Date.now(), p = j.proc = pipe(url(), j.dir); let err = ''; p.stderr.on('data', d => { err = (err + d).slice(-400); }); p.on('error', () => {});
    p.on('close', () => { if (jobs.get(id) !== j) return; j.tries = Date.now() - t > 60000 ? 0 : j.tries + 1; j.proc = null; console.error('sound feed stopped, trying again', err.replace(/https?:\S+/g, '[link]').trim().slice(-160)); j.next = setTimeout(go, Math.min(30000, 2000 * 2 ** Math.min(4, j.tries))); j.next.unref(); }); };
  j.go = go; go();
}
// After a dropped signal returns: connect again now instead of waiting for the next try.
export function restart(id) { const j = jobs.get(id); if (!j) return; j.tries = -1; if (j.proc) j.proc.kill('SIGKILL'); else { clearTimeout(j.next); j.go(); } }
export function stop(id) { const j = jobs.get(id); if (!j) return; jobs.delete(id); j.proc?.kill('SIGKILL'); fs.rm(j.dir, { recursive: true, force: true }, () => {}); }
export const stopAll = () => [...jobs.keys()].forEach(stop);
async function sync() {
  if (!stream.ready()) return; const on = await q(`SELECT id,stream_uid FROM events WHERE status='live' AND stream_uid IS NOT NULL`), ids = new Set(on.map(e => e.id));
  for (const id of jobs.keys()) if (!ids.has(id) && !(jobs.get(id).keep > Date.now())) stop(id); for (const e of on) start(e.id, () => stream.feed(e.stream_uid));
}
if (process.env.NODE_ENV !== 'test') setInterval(() => sync().catch(e => console.error('sound', e.message)), 8000).unref();

// Sound check for performers: measures the last seconds that really arrived, the same sound the fans get.
export async function check(e) {
  if (!jobs.has(e.id)) { if (!stream.ready() || !e.stream_uid) throw new Bad(503, 'The stream for this show is not set up yet.'); start(e.id, () => stream.feed(e.stream_uid)); }
  const j = jobs.get(e.id); if (!j) throw new Bad(503, 'Too many shows are running. Try again soon.'); j.keep = Date.now() + 6e5; return measure(j.dir);
}
export async function measure(dir) {
  const f = fs.readdirSync(dir).filter(x => /^s\d+\.ts$/.test(x)).sort((a, b) => a.slice(1, -3) - b.slice(1, -3)).slice(-4); if (f.length < 2 || Date.now() - fs.statSync(path.join(dir, f.at(-1))).mtimeMs > 40000) return { waiting: true };
  const out = await new Promise(ok => { let t = ''; const p = spawn(process.env.FFMPEG_PATH || 'ffmpeg', ['-hide_banner', '-nostdin', '-i', 'concat:' + f.map(x => path.join(dir, x)).join('|'), '-af', 'ebur128=peak=true', '-f', 'null', '-'], { stdio: ['ignore', 'ignore', 'pipe'] }); const k = setTimeout(() => p.kill('SIGKILL'), 15000); p.stderr.on('data', d => { t = (t + d).slice(-60000); if (!p.head) p.head = t.slice(0, 4000); }); p.on('error', () => ok('')); p.on('close', () => { clearTimeout(k); ok((p.head || '') + t); }); });
  const a = /Audio: (\w+)[^\n]*?(\d+) Hz, (\w+)[^\n]*?(?:(\d+) kb\/s)?\s*$/m.exec(out), sum = out.slice(out.lastIndexOf('Summary:')), I = Number(/I:\s+(-?[\d.]+) LUFS/.exec(sum)?.[1] ?? -70), peak = Number(/Peak:\s+(-?[\d.]+) dBFS/.exec(sum)?.[1] ?? -70); if (!a) return { waiting: true };
  const kbps = Math.round(f.reduce((s, x) => s + fs.statSync(path.join(dir, x)).size, 0) * 8 / 1000 / (Number(/time=(\d+):(\d+):([\d.]+)/.exec(out.slice(out.lastIndexOf('time=')))?.slice(1).reduce((s, x) => s * 60 + Number(x), 0)) || f.length * 4)), tips = [];
  if (I < -45) tips.push('We hear almost nothing. Check the cable and that the right input is chosen in OBS.'); else if (I < -20) tips.push('Too quiet. Turn the input up until the loud parts reach about -6 in OBS.');
  if (peak > -1) tips.push('Too loud: the peaks are distorting. Turn the mixer output down a little.'); if (a[3] !== 'stereo') tips.push('The sound is mono. Choose the stereo input of your sound card.'); if (Number(a[2]) !== 48000) tips.push('Set the sample rate to 48 kHz in OBS and on your sound card.'); if (I >= -45 && kbps < 120) tips.push('The sound is too compressed. Set the audio bitrate in OBS to 320.');
  return { loudness: I, peak, rate: Number(a[2]), stereo: a[3] === 'stereo', kbps, tips, good: !tips.length };
}

// A listening link belongs to one ticket and one place. Making a new one (another phone, a TV) ends the old one.
// It carries its own key because a TV or speaker that fetches it has no sign-in cookie.
export async function issue(ticket) { const k = token(); await q('UPDATE tickets SET play_key=$2 WHERE id=$1', [ticket, sha(k)]); return { url: `/listen/${ticket}.${k}/index.m3u8`, hash: sha(k) }; }
const seen = new Map(); setInterval(() => { const n = Date.now(); for (const [k, v] of seen) if (v.end < n) seen.delete(k); }, 30000).unref();
export const listen = Router();
listen.get('/listen/:key/:file', async (req, res) => {
  res.set({ 'Access-Control-Allow-Origin': '*', 'Cross-Origin-Resource-Policy': 'cross-origin', 'Cache-Control': 'no-store' });
  const { key, file } = req.params, m = /^([0-9a-f-]{36})\.([\w-]{43})$/.exec(key); if (!m || !/^(index\.m3u8|s\d{1,12}\.ts)$/.test(file)) return res.sendStatus(404);
  let v = seen.get(key);
  if (!v || v.end < Date.now()) {
    if (!allow('listen' + req.ip, 3000, 60)) return res.sendStatus(429);
    const t = await one(`SELECT t.play_key,t.event_id FROM tickets t JOIN events e ON e.id=t.event_id JOIN users u ON u.id=t.user_id WHERE t.id=$1 AND NOT t.revoked AND NOT u.banned AND e.status='live'`, [m[1]]);
    v = { id: t?.play_key && same(t.play_key, sha(m[2])) ? t.event_id : null, end: Date.now() + 5000, got: v?.got || new Map() }; seen.set(key, v);
  }
  if (!v.id) return res.sendStatus(403);
  // A link passed around to friends is caught here: each piece of sound is given out only a few times per ticket.
  if (file !== 'index.m3u8') { const n = (v.got.get(file) || 0) + 1; v.got.set(file, n); if (v.got.size > 40) v.got.delete(v.got.keys().next().value); if (n > 4) return res.sendStatus(429); }
  const j = jobs.get(v.id); if (!j) return res.sendStatus(404);
  res.type(file.endsWith('ts') ? 'video/mp2t' : 'application/vnd.apple.mpegurl'); res.sendFile(file, { root: j.dir, cacheControl: false }, e => { if (e && !res.headersSent) res.sendStatus(404); });
});
