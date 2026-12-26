import { Router } from 'express';
import { z } from 'zod';
import { cfg } from './config.js';
import { inTx, one, q } from './db.js';
import { cast, cleanText } from './live.js';
import { Bad, audit, limit, need, uuid } from './security.js';
// The song log: what was played at each show. Rights organisations ask for this list, so it is kept with the show.
export const songs = Router();
const MAX = 400, list = id => q('SELECT id,title,artist,writer,own,played_at FROM songs WHERE event_id=$1 ORDER BY n', [id]);
const mine = async (req, id, open) => { const e = await one(`SELECT id,status FROM events WHERE id=$1 AND dj_id=$2 AND status<>'cancelled'${open ? ` AND ends_at>now()-interval '14 days'` : ''}`, [z.uuid().parse(id), req.user.id]); if (!e) throw new Bad(404, open ? 'Songs can be added until 14 days after the show.' : 'That is not one of your shows.'); return e; };
// One song per line: Artist - Title - Writer. Numbers and times in front, as DJ software exports them, are dropped.
export function read(text) {
  const out = [];
  for (const raw of text.split(/\r?\n/)) {
    let l = cleanText(raw.replace(/\t+/g, ' - ')).replace(/^\s*(?:\[?\d{1,2}:\d{2}(?::\d{2})?\]?\s+)/, '').replace(/^\d{1,3}\s*[.)]\s+/, '').trim(); if (!l) continue;
    const p = l.split(/\s+[-–—]\s+/).map(x => x.trim()).filter(Boolean); if (p.length < 2) throw new Bad(400, `Write each song as Artist - Title. Check this line: ${l.slice(0, 60)}`);
    out.push({ artist: p[0].slice(0, 120), title: p[1].slice(0, 160), writer: p.slice(2).join(' - ').slice(0, 160) });
  }
  if (!out.length) throw new Bad(400, 'Write at least one song.'); if (out.length > 200) throw new Bad(400, 'Add up to 200 songs at a time.'); return out;
}
songs.get('/studio/songs/:event', need('dj', 'admin'), async (req, res) => { const e = await mine(req, req.params.event); res.json({ songs: await list(e.id) }); });
songs.post('/studio/songs', need('dj', 'admin'), limit('songs', 120, 600), async (req, res) => {
  const b = z.object({ event: z.uuid(), text: z.string().max(15000), own: z.boolean().default(false), now: z.boolean().default(false) }).parse(req.body), e = await mine(req, b.event, true), add = read(b.text), now = b.now && e.status === 'live';
  if (b.now && !now) throw new Bad(409, 'Playing now works while the show is live.'); if (now && add.length > 1) throw new Bad(400, 'Write one song for Playing now.');
  await inTx(async t => { await t('SELECT id FROM events WHERE id=$1 FOR UPDATE', [e.id]); if ((await t('SELECT count(*)::int n FROM songs WHERE event_id=$1', [e.id]))[0].n + add.length > MAX) throw new Bad(400, `A show can have up to ${MAX} songs.`); for (const s of add) await t('INSERT INTO songs(id,event_id,artist,title,writer,own,played_at) VALUES($1,$2,$3,$4,$5,$6,$7)', [uuid(), e.id, s.artist, s.title, s.writer, b.own, now ? new Date() : null]); });
  if (now) cast(e.id, { t: 'song', artist: add[0].artist, title: add[0].title }); res.json({ added: add.length, songs: await list(e.id) });
});
songs.post('/studio/songs/remove', need('dj', 'admin'), async (req, res) => { const b = z.object({ event: z.uuid(), id: z.uuid() }).parse(req.body), e = await mine(req, b.event, true); await q('DELETE FROM songs WHERE id=$1 AND event_id=$2', [b.id, e.id]); res.json({ songs: await list(e.id) }); });
// A cell that starts like a formula is made plain text, so opening the file in Excel can never run anything.
const cell = v => { const s = String(v ?? ''); return `"${(/^[=+\-@\t\r]/.test(s) ? "'" + s : s).replace(/"/g, '""')}"`; }, sa = (d, o) => d ? new Intl.DateTimeFormat('en-CA', { timeZone: 'Africa/Johannesburg', hour12: false, ...o }).format(new Date(d)) : '';
songs.get('/admin/songs/:event', need('admin'), async (req, res) => {
  const e = await one(`SELECT e.*,(SELECT count(*)::int FROM tickets WHERE event_id=e.id AND NOT revoked AND tier='std') AS std,(SELECT count(*)::int FROM tickets WHERE event_id=e.id AND NOT revoked AND tier='vip') AS vip FROM events e WHERE id=$1`, [z.uuid().parse(req.params.event)]); if (!e) throw new Bad(404, 'That show is not here.');
  const rows = await list(e.id), D = { year: 'numeric', month: '2-digit', day: '2-digit' }, T = { hour: '2-digit', minute: '2-digit' };
  const out = [['Platform', 'Show', 'Date', 'Performer', 'No', 'Song', 'Artist', 'Writer', 'Own music', 'Time played', 'Listen tickets', 'VIP tickets'], ...rows.map((s, i) => [cfg.name, e.title, sa(e.starts_at, D), e.dj_name, i + 1, s.title, s.artist, s.writer, s.own ? 'Yes' : 'No', sa(s.played_at, T), e.std, e.vip])];
  await audit(req, 'songs_downloaded', { event: e.id }); res.set({ 'Content-Type': 'text/csv; charset=utf-8', 'Content-Disposition': `attachment; filename="songs-${e.slug.replace(/[^a-z0-9-]/g, '')}.csv"` }).send('\ufeff' + out.map(r => r.map(cell).join(',')).join('\r\n'));
});
