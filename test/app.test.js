process.env.NODE_ENV = 'test'; process.env.APP_ORIGIN = 'http://localhost:4555';
process.env.PAYSTACK_WEBHOOK_SECRET = 'whsec_test';
import test, { after, before } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import WebSocket from 'ws';
const { server } = await import('../server/app.js'), { q, one, close } = await import('../server/db.js'), S = await import('../server/security.js'), { settle } = await import('../server/shop.js'), { pay } = await import('../server/integrations.js');
const O = process.env.APP_ORIGIN;
before(() => new Promise(r => server.listen(4555, r))); after(async () => { server.closeAllConnections(); server.close(); await close(); setTimeout(() => process.exit(), 200).unref(); });
const call = async (p, body, cookie, h = {}) => { const r = await fetch(O + '/api' + p, { method: body ? 'POST' : 'GET', headers: { 'Content-Type': 'application/json', Origin: O, 'x-app': '1', ...(cookie ? { Cookie: cookie } : {}), ...h }, body: body && JSON.stringify(body) }); return { s: r.status, j: await r.json().catch(() => ({})), c: r.headers.get('set-cookie')?.split(';')[0], raw: r.headers.get('set-cookie'), h: r.headers }; };
const PW = 'Correct-Horse-77'; let pw;
const user = async (n, role = 'fan') => { pw ||= await S.hashPass(PW); const id = S.uuid(); await q('INSERT INTO users(id,email,name,pass,role,verified) VALUES($1,$2,$3,$4,$5,true)', [id, n + '@t.co.za', n, pw, role]); const t = S.token(); await q(`INSERT INTO sessions(hash,user_id,mfa,expires_at) VALUES($1,$2,$3,now()+interval '1 hour')`, [S.sha(t), id, role === 'admin']); return { id, c: 'sid=' + t }; };
const event = async (o = {}) => { const id = S.uuid(); await q(`INSERT INTO events(id,slug,title,dj_id,dj_name,genre,town,blurb,bpm,starts_at,ends_at,price_std,price_vip,cap_std,cap_vip,status) VALUES($1,$2,'T',$3,'D','g','t','b',112,now(),now()+interval '2 hours',4000,15000,$4,$5,$6)`, [id, id, o.dj || null, o.std ?? 5, o.vip ?? 5, o.status || 'onsale']); return id; };
const ws = (ev, c, origin = O) => new Promise(r => { const w = new WebSocket(`ws://localhost:4555/chat?event=${ev}`, { headers: { Cookie: c || '', Origin: origin } }), log = []; w.on('message', m => log.push(JSON.parse(m))); w.on('open', () => setTimeout(() => r({ w, log }), 150)); w.on('unexpected-response', (_q, x) => r({ s: x.statusCode })); w.on('error', () => {}); });
const nap = ms => new Promise(r => setTimeout(r, ms));

test('requests from other sites are blocked', async () => { const a = await user('csrf'); const e = await event(); assert.equal((await call('/orders', { event: e, tier: 'std' }, a.c, { Origin: 'https://evil.com' })).s, 403); assert.equal((await call('/orders', { event: e, tier: 'std' }, a.c, { 'x-app': '' })).s, 403); });
test('register hides whether an email exists; login needs a confirmed email', async () => {
  const b = { name: 'New One', email: 'new@t.co.za', pass: PW, consent: true }, r1 = await call('/auth/register', b), r2 = await call('/auth/register', b); assert.deepEqual(r1.j, r2.j);
  assert.equal((await call('/auth/login', { email: b.email, pass: PW })).s, 403); await q('UPDATE users SET verified=true WHERE email=$1', [b.email]);
  const l = await call('/auth/login', { email: b.email, pass: PW }); assert.equal(l.s, 200); assert.match(l.raw, /HttpOnly/i); assert.match(l.raw, /SameSite=Lax/i);
  assert.ok(!(await one('SELECT hash FROM sessions WHERE hash=$1', [l.c.slice(4)])), 'raw token is not stored');
  const x = await call('/auth/login', { email: b.email, pass: 'wrong-password-1' }), y = await call('/auth/login', { email: 'nobody@t.co.za', pass: 'wrong-password-1' }); assert.deepEqual([x.s, x.j], [y.s, y.j]);
});
test('password guessing is slowed down', async () => { await user('brute'); let last; for (let i = 0; i < 11; i++) last = await call('/auth/login', { email: 'brute@t.co.za', pass: 'bad-guess-' + i }); assert.equal(last.s, 429); });
test('SQL injection text is treated as plain text', async () => { const r = await call('/watch', { event: "' OR 1=1 --" }, (await user('sql')).c); assert.equal(r.s, 400); });
test('fans cannot reach the control room, and an admin needs two-step', async () => { assert.equal((await call('/admin', null, (await user('fan1')).c)).s, 403); const a = await user('adm', 'admin'); assert.equal((await call('/admin', null, a.c)).s, 200); await q('UPDATE sessions SET mfa=false WHERE user_id=$1', [a.id]); assert.equal((await call('/admin', null, a.c)).s, 403); });
test('two-step code works once only', () => { const s = S.newTotp(), n = Math.floor(Date.now() / 30000), c = S.totp(s, n); assert.equal(S.totpStep(s, c, 0), n); assert.equal(S.totpStep(s, c, n), undefined); });
test('TOTP matches the RFC 6238 test vector', () => assert.equal(S.totp('GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ', 1), '287082'));
test('buyers cannot set the price; 12 buyers for 3 seats sell exactly 3', async () => { const e = await event({ std: 3 }); const us = await Promise.all([...Array(12)].map((_, i) => user('rush' + i))); await q('SELECT 1'); const rs = await Promise.all(us.map(u => call('/orders', { event: e, tier: 'std', amount: 1 }, u.c))); assert.equal(rs.filter(r => r.s === 200).length, 3); assert.equal((await q(`SELECT 1 FROM tickets WHERE event_id=$1`, [e])).length, 3); assert.ok((await q('SELECT amount FROM orders WHERE event_id=$1', [e])).every(o => o.amount === 4000)); });
test('repeat payment messages make one ticket; a wrong amount makes none', async () => {
  const u = await user('payr'), v = await user('payw'), e = await event(), a = S.uuid(), b = S.uuid();
  for (const [o, w] of [[a, u], [b, v]]) { await q(`INSERT INTO orders(id,user_id,event_id,tier,amount,hold_until) VALUES($1,$2,$3,'vip',15000,now()+interval '9 minutes')`, [o, w.id, e]); await q(`INSERT INTO seats VALUES($1,$2,'vip',15000)`, [o, e]); }
  assert.equal(await settle(a, 15000, 'ZAR'), 'paid'); assert.equal(await settle(a, 15000, 'ZAR'), 'done'); assert.equal(await settle(b, 100, 'ZAR'), 'refund_due'); assert.equal((await q('SELECT 1 FROM tickets WHERE event_id=$1', [e])).length, 1);
});
test('weekly show: admin makes 6 Sundays, a 4-night pass gives 4 tickets at 20% off', async () => {
  const a = await user('adm3', 'admin'), d = await user('djw', 'dj'), f = await user('fanw'); await q(`INSERT INTO applications(id,user_id,stage_name,province,town,genre,demo_url,tracklist,followers,original,about,status) VALUES($1,$2,'W','Gauteng','t','g','u','t',1,true,'a','approved')`, [S.uuid(), d.id]);
  const m = await call('/admin/events', { title: 'Soul Sunday', dj: d.id, genre: 'Soul', town: 'Joburg', blurb: 'Slow songs all night', bpm: 90, starts_at: new Date(Date.now() + 864e5).toISOString(), hours: 4, weeks: 6, price_std: 4000, price_vip: 80000, cap_std: 1, cap_vip: 5, lineup: [{ name: 'Zee', kind: 'Artist', time: '19:00' }] }, a.c); assert.equal(m.j.ids?.length, 6, JSON.stringify(m.j));
  assert.equal((await call('/admin/events/status', { id: m.j.ids[0], status: 'onsale' }, a.c)).s, 200); assert.equal((await call('/orders', { event: m.j.ids[4], tier: 'std', pass: true }, f.c)).s, 409);
  const lo = { title: 'Long Night', dj: d.id, genre: 'Soul', town: 'Joburg', blurb: 'Slow songs all night', bpm: 90, starts_at: new Date(Date.now() + 864e5).toISOString(), hours: 6, price_std: 4000, cap_std: 1, cap_vip: 5 };
  assert.equal((await call('/admin/events', { ...lo, price_vip: 119999 }, a.c)).s, 400, 'six hours of VIP is at least R1200'); assert.equal((await call('/admin/events', { ...lo, price_vip: 120000 }, a.c)).s, 200); assert.equal((await call('/admin/events', { ...lo, hours: 1, price_vip: 79900 }, a.c)).s, 400, 'never under R800');
  assert.equal((await call('/quote', { event: m.j.ids[0], tier: 'vip', pass: true }, f.c)).j.amount, 320000, 'no discount on VIP');
  assert.equal((await call('/orders', { event: m.j.ids[0], tier: 'std', pass: true }, f.c)).s, 200); assert.equal((await q('SELECT 1 FROM tickets WHERE user_id=$1', [f.id])).length, 4); assert.equal((await one('SELECT amount FROM orders WHERE user_id=$1', [f.id])).amount, 12800);
  const g = await user('fanw2'); assert.equal((await call('/orders', { event: m.j.ids[3], tier: 'std' }, g.c)).s, 409); assert.equal((await call('/orders', { event: m.j.ids[4], tier: 'std' }, g.c)).s, 200);
});
test('feed: performers post, fans like once and comment, fake photos are refused', async () => {
  const d = await user('djp', 'dj'), f = await user('fanp'), x = await user('fanq'); assert.equal((await call('/feed', { body: 'hi' }, f.c)).s, 403);
  assert.equal((await call('/feed', { body: 'hi', photo: Buffer.from('<svg onload=alert(1)>'.repeat(9)).toString('base64') }, d.c)).s, 400);
  const seg = (m, n) => { const b = Buffer.alloc(n + 2); b[0] = 255; b[1] = m; b.writeUInt16BE(n, 2); return b; }, sof = seg(0xc0, 17); sof.writeUInt16BE(9, 5); sof.writeUInt16BE(9, 7); const gps = seg(0xe1, 40); gps.write('GPS-HOME', 6);
  const jpg = Buffer.concat([Buffer.from([255, 216]), gps, sof, seg(0xda, 12), Buffer.alloc(80), Buffer.from([255, 217]), Buffer.from('<script>')]), p = await call('/feed', { body: 'Tonight', photo: jpg.toString('base64') }, d.c); assert.equal(p.s, 200);
  const im = await fetch(O + `/api/feed/${p.j.id}/photo`), t = Buffer.from(await im.arrayBuffer()).toString('latin1'); assert.equal(im.headers.get('content-type'), 'image/jpeg'); assert.ok(!t.includes('GPS') && !t.includes('script'));
  await call(`/feed/${p.j.id}/like`, { on: true }, f.c); assert.equal((await call(`/feed/${p.j.id}/like`, { on: true }, f.c)).j.likes, 1);
  const c = await call(`/feed/${p.j.id}/comments`, { body: 'Fire set' }, f.c); assert.equal(c.s, 200); assert.equal((await call(`/comments/${c.j.comment.id}/remove`, {}, x.c)).s, 403); assert.equal((await call(`/feed/${p.j.id}/remove`, {}, f.c)).s, 403); assert.equal((await call(`/feed/${p.j.id}/remove`, {}, d.c)).s, 200);
});
test('fake, altered and old payment messages are refused', async () => {
  const raw = Buffer.from('{"event":"charge.success"}'), sig = (t, k = 'whsec_test') => `t=${t},v1=whk_1:` + crypto.createHmac('sha512', k).update(t + '.' + raw).digest('hex'), n = Math.floor(Date.now() / 1000);
  assert.ok(pay.signed(raw, { 'paystack-signature': sig(n) })); assert.ok(!pay.signed(Buffer.from('{}'), { 'paystack-signature': sig(n) })); assert.ok(!pay.signed(raw, { 'paystack-signature': sig(n - 900) })); assert.ok(!pay.signed(raw, { 'paystack-signature': sig(n, 'x') }));
  assert.equal((await fetch(O + '/hooks/paystack', { method: 'POST', body: '{}' })).status, 401);
});
test('no ticket, no show; one ticket plays on one device', async () => {
  const u = await user('seat'), e = await event(); assert.equal((await call('/watch', { event: e }, u.c)).s, 403); await call('/orders', { event: e, tier: 'std' }, u.c); assert.equal((await call('/watch', { event: e }, u.c)).s, 200);
  const t = S.token(); await q(`INSERT INTO sessions(hash,user_id,expires_at) VALUES($1,$2,now()+interval '1 hour')`, [S.sha(t), u.id]); assert.equal((await call('/watch', { event: e }, 'sid=' + t)).s, 409); assert.equal((await call('/watch', { event: e, take: true }, 'sid=' + t)).s, 200); assert.equal((await call('/watch', { event: e }, u.c)).s, 409);
});
test('live comments: standard tickets watch, only VIP and the DJ get in; muting and removal of access work', async () => {
  const dj = await user('djx', 'dj'), v = await user('vipx'), s = await user('stdx'), e = await event({ dj: dj.id }); await call('/orders', { event: e, tier: 'vip' }, v.c); await call('/orders', { event: e, tier: 'std' }, s.c);
  assert.equal((await ws(e, (await user('nopass')).c)).s, 403); const G = await ws(e, s.c); G.w.send(JSON.stringify({ t: 'say', body: 'hi' })); G.w.send('{"t":"heart"}'); await nap(1300); assert.ok(G.log.some(x => x.m === 'Comments are for VIP tickets.')); assert.ok(G.log.some(x => x.t === 'hearts')); assert.ok(G.log.some(x => x.t === 'count' && x.n === 1)); G.w.close(); assert.equal((await ws(e)).s, 401); assert.equal((await ws(e, v.c, 'https://evil.com')).s, 403);
  const V = await ws(e, v.c), D = await ws(e, dj.c); V.w.send(JSON.stringify({ t: 'say', body: '<img src=x onerror=1> hi' })); await nap(200); const m = D.log.find(x => x.t === 'msg'); assert.equal(m.body, '<img src=x onerror=1> hi'); assert.equal(m.dj, false);
  V.w.send(JSON.stringify({ t: 'mute', id: m.id })); await nap(150); assert.ok(V.log.some(x => x.m === 'Only the DJ can do that.')); V.w.send(JSON.stringify({ t: 'say', body: 'go to evil.com' })); await nap(150); assert.ok(V.log.some(x => /Links/.test(x.m)));
  D.w.send(JSON.stringify({ t: 'mute', id: m.id })); await nap(200); V.w.send(JSON.stringify({ t: 'say', body: 'again' })); await nap(200); assert.ok(V.log.some(x => /muted/.test(x.m)));
  const V2 = await user('vipy'); await call('/orders', { event: e, tier: 'vip' }, V2.c); const W = await ws(e, V2.c); await q('UPDATE tickets SET revoked=true WHERE user_id=$1', [V2.id]); let shut; W.w.on('close', c => shut = c); W.w.send(JSON.stringify({ t: 'say', body: 'still here' })); await nap(250); assert.equal(shut, 4003); V.w.close(); D.w.close();
});
test('demo links: only known sites; score under 70 cannot be approved', async () => {
  const u = await user('demo'), a = await user('adm2', 'admin'), b = { kind: 'DJ', stage_name: 'DJ Demo', province: 'Gauteng', town: 'Ennerdale', genre: 'Amapiano', demo_url: 'https://youtu.be/abc', tracklist: 'one, two, three, four', followers: 100, original: true, about: 'I play every weekend.', local: true };
  for (const x of ['javascript:alert(1)', 'http://169.254.169.254/', 'https://youtube.com.evil.com/x', 'https://a@youtu.be/x']) assert.equal((await call('/applications', { ...b, demo_url: x }, u.c)).s, 400);
  assert.equal((await call('/applications', b, u.c)).s, 200); const p = await one('SELECT id FROM applications WHERE user_id=$1', [u.id]), sc = { mixing: 20, selection: 10, energy: 10, following: 10, sound: 10 };
  assert.equal((await call('/admin/review', { id: p.id, approve: true, scores: sc }, a.c)).s, 400); assert.equal((await call('/admin/review', { id: p.id, approve: true, scores: { ...sc, selection: 20 } }, a.c)).s, 200); assert.equal((await one('SELECT role FROM users WHERE id=$1', [u.id])).role, 'dj');
});
test('a DJ cannot read another DJ\'s stream key', async () => { const a = await user('dja', 'dj'), b = await user('djb', 'dj'), e = await event({ dj: a.id }); await q('UPDATE events SET stream_secret=$2 WHERE id=$1', [e, S.seal('{"key":"k"}')]); assert.equal((await call('/studio/key', { event: e }, b.c)).s, 404); assert.equal((await call('/studio/key', { event: e }, a.c)).j.key, 'k'); });
test('standard tickets only ever get sound; VIP gets the video; a TV takes over by code', async () => {
  const { cfg } = await import('../server/config.js'), { jobs } = await import('../server/audio.js'), fs = await import('node:fs'), os = await import('node:os');
  Object.assign(cfg.cf, { customer: 'abc', kid: 'k', pem: Buffer.from(crypto.generateKeyPairSync('rsa', { modulusLength: 2048 }).privateKey.export({ type: 'pkcs8', format: 'pem' })).toString('base64') });
  const s = await user('ears'), v = await user('eyes'), e = await event({ status: 'live' }); await q(`UPDATE events SET stream_uid='SECRETUID' WHERE id=$1`, [e]); for (const [u, tier] of [[s, 'std'], [v, 'vip']]) await call('/orders', { event: e, tier }, u.c);
  const a = await call('/watch', { event: e }, s.c); assert.equal(a.j.src, null); assert.match(a.j.audio, /^\/listen\//); assert.ok(!JSON.stringify(a.j).includes('cloudflarestream')); assert.equal((await call('/watch', { event: e, audio: false }, s.c)).j.src, null);
  const w = await call('/watch', { event: e }, v.c); assert.match(w.j.src, /cloudflarestream/); assert.ok(!w.j.src.includes('SECRETUID'));
  const dir = fs.mkdtempSync(os.tmpdir() + '/t-'); fs.writeFileSync(dir + '/index.m3u8', '#EXTM3U'); fs.writeFileSync(dir + '/s1.ts', 'x'); jobs.set(e, { dir });
  const url = (await call('/watch', { event: e }, s.c)).j.audio, get = u => fetch(O + u).then(r => r.status); assert.equal(await get(url), 200); assert.equal(await get(a.j.audio), 403, 'older link is dead');
  for (const bad of ['..%2f..%2fetc%2fpasswd', 'x.key', 's1.ts%00']) assert.notEqual(await get(url.replace('index.m3u8', bad)), 200);
  const seg = []; for (let i = 0; i < 6; i++) seg.push(await get(url.replace('index.m3u8', 's1.ts'))); assert.deepEqual(seg, [200, 200, 200, 200, 429, 429]);
  const tv = (await call('/tv/new', {})).j; assert.equal((await call('/tv/poll', { secret: tv.secret })).j.linked, false); assert.equal((await call('/tv/link', { event: e, code: tv.code }, (await user('nosy')).c)).s, 403); assert.equal((await call('/tv/link', { event: e, code: 'AAAAAA' }, s.c)).s, 404);
  assert.equal((await call('/tv/link', { event: e, code: tv.code.toLowerCase() }, s.c)).s, 200); const p = await call('/tv/poll', { secret: tv.secret, start: true }); assert.equal(p.j.src, null); assert.equal(await get(p.j.audio), 200); await nap(5200); assert.equal(await get(url), 403, 'phone sound stops when the TV starts');
  assert.equal((await call('/tv/link', { event: e, code: tv.code }, v.c)).s, 404, 'a code works once'); await call('/watch', { event: e }, s.c); assert.equal((await call('/tv/poll', { secret: tv.secret })).j.moved, true);
  const vt = (await call('/tv/new', {})).j; await call('/tv/link', { event: e, code: vt.code }, v.c); assert.match((await call('/tv/poll', { secret: vt.secret, start: true })).j.src, /cloudflarestream/); assert.equal((await call('/watch', { event: e, play: false }, v.c)).j.tv, true); await call('/watch', { event: e }, v.c); assert.equal((await call('/tv/poll', { secret: vt.secret })).j.moved, true);
  await q('UPDATE tickets SET revoked=true WHERE user_id=$1', [s.id]); assert.equal((await call('/watch', { event: e }, s.c)).s, 403); jobs.delete(e);
});
test('voice messages: only VIP can send, only the performer can hear, fakes are refused', async () => {
  const d = await user('djv', 'dj'), o = await user('djo', 'dj'), v = await user('vv'), s = await user('vs'), e = await event({ dj: d.id }); await call('/orders', { event: e, tier: 'vip' }, v.c); await call('/orders', { event: e, tier: 'std' }, s.c);
  const send = (c, b) => fetch(O + '/api/voice/' + e, { method: 'POST', headers: { Origin: O, 'x-app': '1', Cookie: c, 'Content-Type': 'audio/webm' }, body: b }).then(r => r.status), ok = Buffer.concat([Buffer.from([0x1a, 0x45, 0xdf, 0xa3]), Buffer.alloc(400)]);
  assert.equal(await send(s.c, ok), 403); assert.equal(await send(v.c, Buffer.from('<script>alert(1)</script>'.repeat(20))), 400); assert.equal(await send(v.c, Buffer.concat([ok, Buffer.alloc(8e5)])), 413);
  const D = await ws(e, d.c), V = await ws(e, v.c); assert.equal(await send(v.c, ok), 200); await nap(100); const m = D.log.find(x => x.t === 'voice'); assert.ok(m); assert.ok(!V.log.some(x => x.t === 'voice'));
  const hear = c => fetch(O + `/api/voice/${m.id}/sound`, { headers: { Cookie: c } }); assert.equal((await hear(o.c)).status, 404); assert.equal((await hear(v.c)).status, 403); const h = await hear(d.c); assert.equal(h.status, 200); assert.equal(h.headers.get('content-type'), 'audio/webm'); D.w.close(); V.w.close();
});
test('admin portal: block a person, pay out only finished shows; others are refused', async () => {
  const a = await user('adm4', 'admin'), f = await user('rude'), d = await user('djz', 'dj'), e = await event({ dj: d.id }); for (const c of [f.c, d.c]) { assert.equal((await call('/admin/people?q=', null, c)).s, 403); assert.equal((await call('/admin/payout', { id: e }, c)).s, 403); }
  assert.equal((await call('/admin/people?q=rude', null, a.c)).j.people.length, 1); assert.equal((await call('/admin/people?q=%25', null, a.c)).j.people.length, 0); assert.equal((await call('/admin/people', { id: f.id, ban: true }, a.c)).s, 200); assert.equal((await call('/tickets', null, f.c)).s, 401); assert.equal((await call('/admin/people', { id: a.id, ban: true }, a.c)).s, 409);
  assert.equal((await call('/admin/payout', { id: e }, a.c)).s, 409); await q(`UPDATE events SET status='ended' WHERE id=$1`, [e]); assert.equal((await call('/admin/payout', { id: e }, a.c)).s, 200); assert.equal((await call('/studio', null, d.c)).j.events[0].paid_out, true);
});
test('follow, notices, likes and blocks work together', async () => {
  const d = await user('zane', 'dj'), f = await user('fola'), hd = (await call('/auth/me', null, d.c)).j.user.handle, hf = (await call('/auth/me', null, f.c)).j.user.handle; assert.ok(hd && hf);
  const n = new WebSocket('ws://localhost:4555/notify', { headers: { Cookie: d.c, Origin: O } }), got = []; n.on('message', m => got.push(JSON.parse(m))); await new Promise(r => n.on('open', r)); await nap(60);
  assert.equal((await call('/follow', { handle: hd, on: true }, f.c)).j.followers, 1); await call('/follow', { handle: hd, on: true }, f.c); await nap(80); assert.equal(got.length, 1, 'told once, at once'); assert.match(got[0].body, /following you/);
  const p = await call('/feed', { body: 'New set on Friday' }, d.c); await nap(120); assert.ok((await call('/notices', null, f.c)).j.notices.some(x => x.link === 'post-' + p.j.id)); assert.equal((await call('/feed?tab=following', null, f.c)).j.posts.length, 1);
  await call('/settings/prefs', { activity: false, follows: true, shows: true, posts: true }, d.c); await call(`/feed/${p.j.id}/like`, { on: true }, f.c); assert.ok(!(await call('/notices', null, d.c)).j.notices.some(x => x.kind === 'activity'), 'switched off');
  const u = (await call('/u/' + hd, null, f.c)).j; assert.equal(u.user.following, true); assert.ok(!JSON.stringify(u).includes('@t.co.za'), 'email never shown'); assert.equal(u.posts.length, 1);
  await call('/block', { handle: hf, on: true }, d.c); assert.equal((await call('/u/' + hd, null, f.c)).s, 404); assert.ok(!(await call('/feed', null, f.c)).j.posts.some(x => x.id === p.j.id)); assert.equal((await call(`/feed/${p.j.id}/comments`, { body: 'hey' }, f.c)).s, 403); n.close();
  assert.equal((await fetch('http://localhost:4555/api/notices')).status, 401); assert.equal((await call('/push', { endpoint: 'http://169.254.169.254/x', keys: { p256dh: 'a'.repeat(88), auth: 'a'.repeat(22) } }, f.c)).s, 400);
});
test('tickets: promo, upgrade and giving a ticket all keep the seat count right', async () => {
  const a = await user('adm5', 'admin'), u = await user('upg'), w = await user('mate'), e = await event({ std: 2, vip: 1 }); assert.equal((await call('/admin/promo', { code: 'FEST50', off: 50, uses: 1, days: 5 }, a.c)).s, 200); assert.equal((await call('/admin/promo', { code: 'X50', off: 50, uses: 1, days: 5 }, u.c)).s, 403);
  assert.deepEqual((await call('/quote', { event: e, tier: 'std', promo: 'fest50' }, u.c)).j, { amount: 2000, full: 4000, nights: 1 }); await call('/orders', { event: e, tier: 'std', promo: 'FEST50' }, u.c); assert.equal((await one('SELECT amount FROM orders WHERE user_id=$1', [u.id])).amount, 2000);
  assert.equal((await call('/orders', { event: e, tier: 'std', promo: 'FEST50' }, w.c)).s, 409, 'used up'); assert.equal((await call('/orders', { event: e, upgrade: true }, w.c)).s, 409, 'nothing to upgrade');
  assert.equal((await call('/orders', { event: e, upgrade: true }, u.c)).s, 200); assert.equal((await one('SELECT tier FROM tickets WHERE user_id=$1', [u.id])).tier, 'vip'); assert.equal((await one('SELECT amount FROM orders WHERE user_id=$1 AND upgrade', [u.id])).amount, 11000);
  const x = (await call('/events')).j.events.find(y => y.id === e); assert.equal(x.sold_std, 0, 'standard seat is free again'); assert.equal(x.sold_vip, 1); assert.equal((await call('/orders', { event: e, tier: 'vip' }, w.c)).s, 409);
  await q(`UPDATE events SET starts_at=now()+interval '1 hour' WHERE id=$1`, [e]); const t = (await call('/tickets', null, u.c)).j.tickets[0], hw = (await call('/auth/me', null, w.c)).j.user.handle; assert.equal((await call('/tickets/give', { ticket: t.ticket, handle: hw }, w.c)).s, 404, 'not yours to give');
  assert.equal((await call('/tickets/give', { ticket: t.ticket, handle: '@' + hw }, u.c)).s, 200); assert.equal((await call('/watch', { event: e }, u.c)).s, 403); assert.equal((await call('/watch', { event: e }, w.c)).s, 200); assert.equal((await call('/tickets/give', { ticket: t.ticket, handle: (await call('/auth/me', null, u.c)).j.user.handle }, w.c)).s, 409, 'only once');
});
test('a cancelled show refunds everyone exactly once', async () => {
  const { refunded } = await import('../server/shop.js'), a = await user('adm6', 'admin'), u = await user('sadfan'), e = await event(); await call('/orders', { event: e, tier: 'vip' }, u.c); assert.equal((await call('/admin/events/cancel', { id: e }, u.c)).s, 403);
  assert.equal((await call('/admin/events/cancel', { id: e }, a.c)).j.refunds, 1); assert.equal((await call('/admin/events/cancel', { id: e }, a.c)).s, 409); assert.equal((await call('/watch', { event: e }, u.c)).s, 403); assert.ok((await call('/notices', null, u.c)).j.notices.some(n => /cancelled/.test(n.body)));
  const r = await one('SELECT * FROM refunds WHERE event_id=$1', [e]); assert.equal(r.amount, 15000); assert.equal((await call('/admin/refund', { id: r.id }, a.c)).s, 503); const two = await Promise.all([1, 2].map(() => call('/admin/refund', { id: r.id, byHand: true }, a.c))); assert.deepEqual(two.map(x => x.s).sort(), [200, 409]);
  assert.equal((await one('SELECT status FROM orders WHERE id=$1', [r.order_id])).status, 'refunded'); await refunded(r.order_id, 15000, true); assert.equal((await call('/orders', null, u.c)).j.orders[0].back, 15000);
});
test('settings: devices, password, download and delete', async () => {
  const u = await user('setta'), o = await user('othr'), t = S.token(); await q(`INSERT INTO sessions(hash,user_id,expires_at,agent) VALUES($1,$2,now()+interval '1 hour','Old phone')`, [S.sha(t), u.id]); const old = (await call('/settings/devices', null, u.c)).j.devices.find(d => !d.here);
  await call('/settings/devices/out', { id: old.id }, o.c); assert.equal((await call('/tickets', null, 'sid=' + t)).s, 200, 'others cannot sign you out'); await call('/settings/devices/out', { id: old.id }, u.c); assert.equal((await call('/tickets', null, 'sid=' + t)).s, 401);
  const P = { name: 'Setta', handle: 'setta_za', bio: 'Hi', town: 'Joburg' }; assert.equal((await call('/settings/profile', P, u.c)).s, 200); assert.equal((await call('/settings/profile', { ...P }, o.c)).s, 409); assert.equal((await call('/settings/profile', { ...P, handle: 'livecrest_help' }, o.c)).s, 409);
  assert.equal((await call('/settings/password', { old: 'nope-nope-nope', pass: 'Brand-New-Pass-9' }, u.c)).s, 401); assert.equal((await call('/settings/password', { old: PW, pass: 'Brand-New-Pass-9' }, u.c)).s, 200); assert.equal((await call('/settings/export', null, u.c)).j.account.handle, 'setta_za');
  assert.equal((await call('/settings/delete', { pass: PW }, u.c)).s, 401); assert.equal((await call('/settings/delete', { pass: 'Brand-New-Pass-9' }, u.c)).s, 200); assert.equal((await call('/tickets', null, u.c)).s, 401); assert.match((await one('SELECT email FROM users WHERE id=$1', [u.id])).email, /^deleted-/); assert.equal((await call('/u/setta_za')).s, 404);
});
test('going live tells ticket holders and followers; admin settings reach the shop', async () => {
  const { tick } = await import('../server/shows.js'), a = await user('adm7', 'admin'), d = await user('djn', 'dj'), h = await user('hold'), f = await user('foll'), e = await event({ dj: d.id, status: 'draft' }), hd = (await call('/auth/me', null, d.c)).j.user.handle; await call('/follow', { handle: hd, on: true }, f.c);
  await call('/admin/events/status', { id: e, status: 'onsale' }, a.c); await q(`UPDATE events SET starts_at=now()+interval '30 minutes' WHERE id=$1`, [e]); await call('/orders', { event: e, tier: 'std' }, h.c); await tick(); await tick(); assert.equal((await call('/notices', null, h.c)).j.notices.filter(n => /starts at/.test(n.body)).length, 1);
  assert.equal((await call('/studio/live', { event: e, on: true }, d.c)).s, 200); assert.ok((await call('/notices', null, h.c)).j.notices.some(n => n.link === 'live-' + e)); assert.ok((await call('/notices', null, f.c)).j.notices.some(n => /is live now/.test(n.body)));
  assert.equal((await call('/admin/settings', { djShare: .8, vipMin: 80000, vipHour: 20000, passOff: .25, notice: 'Hi', demos: false }, a.c)).s, 200); assert.equal((await call('/auth/me')).j.passOff, .25); assert.equal((await call('/studio', null, d.c)).j.djShare, .8); assert.equal((await call('/admin/settings', { djShare: 5, vipMin: 80000, vipHour: 20000, passOff: .2, notice: '', demos: true }, a.c)).s, 400); await call('/admin/settings', { djShare: .7, vipMin: 80000, vipHour: 20000, passOff: .2, notice: '', demos: true }, a.c);
  assert.ok((await call('/admin/announce', { to: 'dj', text: 'Sound check at six' }, a.c)).j.n >= 1); assert.equal((await call('/admin', null, a.c)).j.days.length, 14);
});
test('the owner address becomes the first admin only after choosing a new password', async () => {
  const { cfg } = await import('../server/config.js'); cfg.admin = 'owner@t.co.za'; await q(`UPDATE users SET role='fan' WHERE role='admin'`);
  const mk = async (id, kind) => { const t = S.token(); await q(`INSERT INTO mail_tokens VALUES($1,$2,$3,now()+interval '1 hour')`, [S.sha(t), id, kind]); return t; };
  await call('/auth/register', { name: 'Owner', email: cfg.admin, pass: 'Stranger-Knows-1', consent: true }); await nap(50); const u = await one('SELECT id FROM users WHERE email=$1', [cfg.admin]), role = async () => (await one('SELECT role FROM users WHERE id=$1', [u.id])).role;
  assert.equal((await call('/auth/verify', { token: await mk(u.id, 'verify') })).s, 200); assert.equal(await role(), 'fan');
  assert.equal((await call('/auth/reset', { token: await mk(u.id, 'reset'), pass: PW })).s, 200); assert.equal(await role(), 'admin'); assert.notEqual((await call('/auth/login', { email: cfg.admin, pass: 'Stranger-Knows-1' })).s, 200);
  const o = await user('other1'); assert.equal((await call('/auth/reset', { token: await mk(o.id, 'reset'), pass: PW })).s, 200); assert.equal((await one('SELECT role FROM users WHERE id=$1', [o.id])).role, 'fan'); cfg.admin = '';
});
test('/admin opens the team door and is not listed anywhere', async () => { const r = await fetch(O + '/admin', { redirect: 'manual' }); assert.equal(r.status, 302); assert.equal(r.headers.get('location'), '/#admin'); assert.match(r.headers.get('x-robots-tag'), /noindex/); for (const p of ['/robots.txt', '/sitemap.xml', '/']) assert.ok(!/admin/i.test(await (await fetch(O + p)).text()), p); });
test('shared links show a safe title and picture', async () => {
  const e = await event(); await q(`UPDATE events SET title='<script>x</script> Night' WHERE id=$1`, [e]); const t = await (await fetch(O + '/show/' + e)).text(); assert.match(t, /og:image/); assert.match(t, /&lt;script&gt;/); assert.ok(!t.includes('<script>')); assert.equal((await fetch(O + '/show/nope')).status, 404);
  const d = await event({ status: 'draft' }); assert.equal((await fetch(O + '/show/' + d)).status, 404, 'drafts stay private'); assert.ok(!(await (await fetch(O + '/sitemap.xml')).text()).includes(d)); assert.match(await (await fetch(O + '/robots.txt')).text(), /Disallow: \/api/);
  const c = await fetch(O + '/app.js', { headers: { 'Accept-Encoding': 'gzip' } }); assert.equal(c.headers.get('content-encoding'), 'gzip');
});
test('security headers are set and errors reveal nothing', async () => { const r = await fetch(O + '/nope'); assert.match(r.headers.get('content-security-policy'), /default-src 'none'/); assert.ok(!r.headers.get('x-powered-by')); const x = await fetch(O + '/api/orders', { method: 'POST', headers: { 'Content-Type': 'application/json', Origin: O, 'x-app': '1' }, body: '{bad' }); assert.ok(!/at |node/.test(await x.text())); });
