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
  const m = await call('/admin/events', { title: 'Soul Sunday', dj: d.id, genre: 'Soul', town: 'Joburg', blurb: 'Slow songs all night', bpm: 90, starts_at: new Date(Date.now() + 864e5).toISOString(), hours: 4, weeks: 6, price_std: 10000, price_vip: 80000, cap_std: 1, cap_vip: 5, lineup: [{ name: 'Zee', kind: 'Artist', time: '19:00' }] }, a.c); assert.equal(m.j.ids?.length, 6, JSON.stringify(m.j));
  assert.equal((await call('/admin/events/status', { id: m.j.ids[0], status: 'onsale' }, a.c)).s, 200); assert.equal((await call('/orders', { event: m.j.ids[4], tier: 'std', pass: true }, f.c)).s, 409);
  const lo = { title: 'Long Night', dj: d.id, genre: 'Soul', town: 'Joburg', blurb: 'Slow songs all night', bpm: 90, starts_at: new Date(Date.now() + 864e5).toISOString(), hours: 6, price_std: 15000, cap_std: 1, cap_vip: 5 };
  assert.equal((await call('/admin/events', { ...lo, price_vip: 119999 }, a.c)).s, 400, 'six hours of VIP is at least R1200'); assert.equal((await call('/admin/events', { ...lo, price_vip: 120000 }, a.c)).s, 200); assert.equal((await call('/admin/events', { ...lo, hours: 1, price_vip: 79900 }, a.c)).s, 400, 'never under R800');
  assert.equal((await call('/admin/events', { ...lo, price_std: 14900, price_vip: 120000 }, a.c)).s, 400, 'six hours of listening is at least R150'); assert.equal((await call('/admin/events', { ...lo, price_std: 0, price_vip: 0 }, a.c)).s, 200, 'a free show is allowed');
  assert.equal((await call('/quote', { event: m.j.ids[0], tier: 'vip', pass: true }, f.c)).j.amount, 320000, 'no discount on VIP');
  assert.equal((await call('/orders', { event: m.j.ids[0], tier: 'std', pass: true }, f.c)).s, 200); assert.equal((await q('SELECT 1 FROM tickets WHERE user_id=$1', [f.id])).length, 4); assert.equal((await one('SELECT amount FROM orders WHERE user_id=$1', [f.id])).amount, 32000);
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
  const hear = c => fetch(O + `/api/voice/${m.id}/sound`, { headers: { Cookie: c } }); assert.equal((await hear(o.c)).status, 404); assert.equal((await hear(v.c)).status, 404); const h = await hear(d.c); assert.equal(h.status, 200); assert.equal(h.headers.get('content-type'), 'audio/webm'); D.w.close(); V.w.close();
});
test('admin portal: block a person, pay out only finished shows; others are refused', async () => {
  const a = await user('adm4', 'admin'), f = await user('rude'), d = await user('djz', 'dj'), e = await event({ dj: d.id }); for (const c of [f.c, d.c]) { assert.equal((await call('/admin/people?q=', null, c)).s, 403); assert.equal((await call('/admin/money', null, c)).s, 403); }
  assert.equal((await call('/admin/people?q=rude', null, a.c)).j.people.length, 1); assert.equal((await call('/admin/people?q=%25', null, a.c)).j.people.length, 0); assert.equal((await call('/admin/people', { id: f.id, ban: true }, a.c)).s, 200); assert.equal((await call('/tickets', null, f.c)).s, 401); assert.equal((await call('/admin/people', { id: a.id, ban: true }, a.c)).s, 409);
  await q(`UPDATE events SET status='ended' WHERE id=$1`, [e]); // payouts are covered in the money tests below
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
  const { refunded } = await import('../server/shop.js'), a = await user('adm6', 'admin'), u = await user('sadfan'), e = await event(); await q('UPDATE events SET price_vip=80000 WHERE id=$1', [e]); await call('/orders', { event: e, tier: 'vip' }, u.c); assert.equal((await call('/admin/events/cancel', { id: e }, u.c)).s, 403);
  assert.equal((await call('/admin/events/cancel', { id: e }, a.c)).j.refunds, 1); assert.equal((await call('/admin/events/cancel', { id: e }, a.c)).s, 409); assert.equal((await call('/watch', { event: e }, u.c)).s, 403); assert.ok((await call('/notices', null, u.c)).j.notices.some(n => /cancelled/.test(n.body)));
  const r = await one('SELECT * FROM refunds WHERE event_id=$1', [e]); assert.equal(r.amount, 80000); assert.equal((await call('/admin/refund', { id: r.id }, a.c)).s, 503); const two = await Promise.all([1, 2].map(() => call('/admin/refund', { id: r.id, byHand: true }, a.c))); assert.deepEqual(two.map(x => x.s).sort(), [200, 409]);
  assert.equal((await one('SELECT status FROM orders WHERE id=$1', [r.order_id])).status, 'refunded'); await refunded(r.order_id, 80000, true); assert.equal((await call('/orders', null, u.c)).j.orders[0].back, 80000);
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
  assert.equal((await call('/admin/settings', { djShare: .8, stdMin: 10000, stdHour: 2500, vipMin: 80000, vipHour: 20000, passOff: .25, notice: 'Hi', demos: false }, a.c)).s, 200); assert.equal((await call('/auth/me')).j.passOff, .25); assert.equal((await call('/studio', null, d.c)).j.djShare, .8); assert.equal((await call('/admin/settings', { djShare: 5, stdMin: 10000, stdHour: 2500, vipMin: 80000, vipHour: 20000, passOff: .2, notice: '', demos: true }, a.c)).s, 400); await call('/admin/settings', { djShare: .7, stdMin: 10000, stdHour: 2500, vipMin: 80000, vipHour: 20000, passOff: .2, notice: '', demos: true }, a.c);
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
const { pulse } = await import('../server/rescue.js'), { finish, missedPart, tick } = await import('../server/shows.js'), { read } = await import('../server/songs.js');
const paid = async (e, tier, share, dj) => { const u = await user('pd' + S.uuid().slice(0, 8)), o = S.uuid(); await q(`INSERT INTO orders(id,user_id,event_id,tier,amount,status,hold_until) VALUES($1,$2,$3,$4,$5,'paid',now())`, [o, u.id, e, tier, share]); await q('INSERT INTO seats(order_id,event_id,tier,share) VALUES($1,$2,$3,$4)', [o, e, tier, share]); await q('INSERT INTO tickets(id,order_id,user_id,event_id,tier) VALUES($1,$2,$3,$4,$5)', [S.uuid(), o, u.id, e, tier]); return { ...u, o }; };
test('missed time: small breaks are free, half or more is a full refund, between is the missed part', () => {
  const s = Date.UTC(2027, 0, 1, 18), e = { starts_at: new Date(s), ends_at: new Date(s + 4 * 36e5), lost_secs: 0, lost_at: null }, m = 6e4, at = (x, now) => missedPart({ ...e, ...x }, s + now * m);
  assert.equal(at({}, 240), 0); assert.equal(at({}, 260), 0); assert.equal(at({}, 232), 0); assert.equal(at({ lost_secs: 540 }, 240), 0); assert.equal(at({}, 180), .25); assert.equal(at({ lost_secs: 1800 }, 240), .125);
  assert.equal(at({ lost_at: new Date(s + 60 * m) }, 75), 1); assert.equal(at({ lost_at: new Date(s + 180 * m) }, 195), .25); assert.equal(at({ lost_at: new Date(s + 239 * m) }, 245), 0); assert.equal(at({}, 10), 1);
});
test('show rescue: one missed check or no answer changes nothing; a drop holds places, a return resumes, a lost show is refunded once', async () => {
  const d = await user('djr', 'dj'), e = await event({ dj: d.id, status: 'live' }); await q(`UPDATE events SET stream_uid='u1' WHERE id=$1`, [e]); const a = await paid(e, 'vip', 80000), b = await paid(e, 'std', 10000), c = await ws(e, a.c), t = Date.now(), row = () => one('SELECT * FROM events WHERE id=$1', [e]);
  await pulse(async () => null, t); await pulse(async () => { throw Error('x'); }, t); await pulse(async () => null, t + 9e4); assert.equal((await row()).lost_at, null); await pulse(async () => false, t); await pulse(async () => true, t + 8e3); await pulse(async () => false, t + 16e3); assert.equal((await row()).lost_at, null);
  await pulse(async () => false, t + 24e3); assert.ok((await row()).lost_at); const w = await call('/watch', { event: e }, b.c); assert.equal(w.s, 200); assert.ok(w.j.lost); await nap(60); assert.ok(c.log.some(m => m.t === 'lost'));
  await pulse(async () => true, t + 136e3); let r = await row(); assert.equal(r.lost_at, null); assert.equal(r.lost_secs, 120); assert.equal(r.status, 'live'); await nap(60); assert.ok(c.log.some(m => m.t === 'back'));
  await pulse(async () => false, t + 200e3); await pulse(async () => false, t + 208e3); await pulse(async () => null, t + 5e6); assert.equal((await row()).status, 'live'); await pulse(async () => false, t + 200e3 + 14 * 6e4); assert.equal((await row()).status, 'live'); await pulse(async () => false, t + 200e3 + 16 * 6e4);
  assert.equal((await row()).status, 'ended'); const f = await q('SELECT amount,status FROM refunds WHERE event_id=$1 ORDER BY amount', [e]); assert.deepEqual(f, [{ amount: 10000, status: 'due' }, { amount: 80000, status: 'due' }]); await nap(60); assert.equal(c.log.find(m => m.t === 'over').part, 1); await assert.rejects(finish(e)); assert.equal((await q('SELECT 1 FROM refunds WHERE event_id=$1', [e])).length, 2);
  const s = (await call('/studio', null, d.c)).j.events[0]; assert.equal(s.gross, 0); await q(`UPDATE orders SET status='refunded' WHERE id=$1`, [a.o]); await q(`UPDATE refunds SET status='done' WHERE order_id=$1`, [a.o]); assert.equal((await call('/studio', null, d.c)).j.events[0].gross, 0); c.w.close();
});
test('a show that nobody took live is refunded in full; one that played to the end is not', async () => { const e = await event(), g = await event({ status: 'live' }); await paid(e, 'std', 9000); await paid(g, 'std', 9000); await q(`UPDATE events SET starts_at=now()-interval '3 hours',ends_at=now()-interval '31 minutes' WHERE id=ANY($1::uuid[])`, [[e, g]]); await tick(); assert.deepEqual((await q('SELECT id,status FROM events WHERE id=ANY($1::uuid[]) ORDER BY status', [[e, g]])).map(x => x.status), ['cancelled', 'ended']); assert.equal((await q('SELECT 1 FROM refunds WHERE event_id=$1 AND amount=9000', [e])).length, 1); assert.equal((await q('SELECT 1 FROM refunds WHERE event_id=$1', [g])).length, 0); });
test('performer link: opens and sales are counted, and only for that performer', async () => {
  const d = await user('lnkdj', 'dj'), x = await user('lnkdjx', 'dj'), f = await user('lnkf'), g = await user('lnkg'), e = await event({ dj: d.id }); await q(`UPDATE users SET handle='djl' WHERE id=$1`, [d.id]); await q(`UPDATE users SET handle='djx' WHERE id=$1`, [x.id]); assert.equal((await call('/link', { event: e })).j.handle, 'djl');
  for (const [u, via] of [[f, 'djl'], [g, 'djx'], [d, 'djl']]) assert.equal((await call('/orders', { event: e, tier: 'std', via }, u.c)).s, 200); const s = (await call('/studio', null, d.c)).j.events[0]; assert.deepEqual([s.link_visits, s.link_sold, s.link_money, s.sold], [1, 1, 4000, 3]); assert.match(await (await fetch(O + '/go/' + e)).text(), /#go-/);
});
test('song log: lists are read, strangers are kept out, and the file is safe to open', async () => {
  assert.deepEqual(read('1. Kabza - Sponono - K. Motha\n[00:04:10] DJ Maphorisa – Izolo\n\nJay-Z - 4:44'), [{ artist: 'Kabza', title: 'Sponono', writer: 'K. Motha' }, { artist: 'DJ Maphorisa', title: 'Izolo', writer: '' }, { artist: 'Jay-Z', title: '4:44', writer: '' }]); assert.throws(() => read('no dash here'));
  const d = await user('sngdj', 'dj'), o = await user('sngo', 'dj'), a = await user('sngadm', 'admin'), e = await event({ dj: d.id, status: 'live' }), c = await ws(e, d.c); assert.equal((await call('/studio/songs', { event: e, text: 'A - B' }, o.c)).s, 404); assert.equal((await call('/studio/songs', { event: e, text: '=cmd() - "B"\nC - D' }, d.c)).j.added, 2);
  assert.equal((await call('/studio/songs', { event: e, text: 'E - F', now: true }, d.c)).s, 200); await nap(60); assert.ok(c.log.some(m => m.t === 'song' && m.title === 'F')); assert.equal((await call('/admin/songs/' + e, null, d.c)).s, 403); const r = await fetch(O + '/api/admin/songs/' + e, { headers: { Cookie: a.c } }), t = await r.text(); assert.match(t, /"'=cmd\(\)"/); assert.match(t, /"""B"""/); assert.equal(t.split('\r\n').length, 4); c.w.close();
});
test('fan on air: needs the fan to agree, plays once, and only people in the show can hear it', async () => {
  const d = await user('airdj', 'dj'), z = await user('airout'), e = await event({ dj: d.id, status: 'live' }), v = await paid(e, 'vip', 100), l = await paid(e, 'std', 100), snd = Buffer.concat([Buffer.from([0x1a, 0x45, 0xdf, 0xa3]), Buffer.alloc(500)]), send = air => fetch(`${O}/api/voice/${e}?air=${air}`, { method: 'POST', headers: { Cookie: v.c, Origin: O, 'x-app': '1', 'Content-Type': 'audio/webm' }, body: snd }), hear = async (id, u) => (await fetch(`${O}/api/voice/${id}/sound`, { headers: { Cookie: u.c } })).status;
  assert.equal((await send(0)).status, 200); assert.equal((await send(1)).status, 200); const [no] = await q('SELECT id FROM voices WHERE event_id=$1 AND NOT may_air', [e]), [yes] = await q('SELECT id FROM voices WHERE event_id=$1 AND may_air', [e]), c = await ws(e, l.c);
  assert.equal(await hear(yes.id, l), 404); assert.equal((await call('/studio/air', { voice: no.id }, d.c)).s, 403); assert.equal((await call('/studio/air', { voice: yes.id }, l.c)).s, 403); assert.equal((await call('/studio/air', { voice: yes.id }, d.c)).s, 200); assert.equal((await call('/studio/air', { voice: yes.id }, d.c)).s, 409);
  await nap(60); assert.ok(c.log.some(m => m.t === 'air' && m.id === yes.id)); assert.equal(await hear(yes.id, l), 200); assert.equal(await hear(yes.id, z), 404); assert.equal(await hear(no.id, l), 404); await q(`UPDATE voices SET aired_at=now()-interval '3 minutes' WHERE id=$1`, [yes.id]); assert.equal(await hear(yes.id, l), 404); c.w.close();
});
test('demo upload: pieces are joined and checked, fakes are refused, and only the team can play it', async () => {
  const http = await import('node:http'), { cfg } = await import('../server/config.js'), F = await import('../server/files.js'), store = new Map(), ups = new Map(), seen = [];
  const s3 = http.createServer((rq, rs) => { const c = []; rq.on('data', d => c.push(d)); rq.on('end', () => { const u = new URL(rq.url, 'http://x'), k = u.pathname, p = u.searchParams, b = Buffer.concat(c), id = p.get('uploadId'); seen.push(rq.method + ' ' + k); const end = (s, t = '', h = {}) => { rs.writeHead(s, h); rs.end(t); };
    if (!p.has('X-Amz-Signature') && !rq.headers.authorization && rq.method !== 'OPTIONS') return end(403); if (rq.method === 'OPTIONS') return end(200, '', { 'access-control-allow-origin': O }); if (p.has('cors')) return end(200); if (p.has('uploads')) { ups.set('u' + ups.size, new Map()); return end(200, `<UploadId>u${ups.size - 1}</UploadId>`); }
    if (rq.method === 'PUT') { ups.get(id).set(+p.get('partNumber'), b); return end(200); } if (id && rq.method === 'GET') return end(200, [...ups.get(id)].map(([n, x]) => `<Part><PartNumber>${n}</PartNumber><ETag>e</ETag><Size>${x.length}</Size></Part>`).join('')); if (id && rq.method === 'POST') { store.set(k, Buffer.concat([...ups.get(id)].sort((a, z) => a[0] - z[0]).map(x => x[1]))); return end(200, '<ok/>'); }
    if (rq.method === 'DELETE') { store.delete(k); return end(204); } const x = store.get(k); x ? end(200, x.subarray(0, 64), { 'content-type': p.get('response-content-type') || 'x' }) : end(404); }); }); await new Promise(r => s3.listen(4577, r));
  Object.assign(cfg.s3, { endpoint: 'http://localhost:4577', bucket: 'b', id: 'i', secret: 's', path: true }); const u = await user('upl'), z = await user('uplz'), a = await user('uplad', 'admin'); assert.equal((await call('/demo/start', { size: 5000 }, u.c)).s, 503); await F.check(); assert.equal(F.uploads.ready, true);
  const app = { kind: 'DJ', stage_name: 'DJ Up', province: 'Gauteng', town: 'Ennerdale', genre: 'House', tracklist: 'one, two, three, four', followers: 10, original: true, about: 'I play every weekend.', local: true }, send = async (buf, who = u) => { const s = await call('/demo/start', { size: buf.length }, who.c), n = Math.ceil(buf.length / s.j.part); for (let i = 1; i <= n; i++) { const { j } = await call('/demo/parts', { id: s.j.id, n: [i] }, who.c); assert.equal((await fetch(j.urls[0], { method: 'PUT', body: buf.subarray((i - 1) * s.j.part, i * s.j.part) })).status, 200); } return s.j.id; };
  assert.equal((await call('/demo/start', { size: 2 ** 31 }, u.c)).s, 400); const bad = await send(Buffer.from('<html>'.repeat(300))); assert.equal((await call('/demo/done', { id: bad }, u.c)).s, 400); assert.equal((await one('SELECT count(*)::int n FROM uploads')).n, 0);
  const half = (await call('/demo/start', { size: 9000 }, u.c)).j.id; assert.equal((await call('/demo/done', { id: half }, u.c)).s, 409); assert.equal((await call('/applications', { ...app, demo_file: half }, u.c)).s, 400); assert.equal((await call('/demo/parts', { id: half, n: [1] }, z.c)).s, 404);
  const good = Buffer.alloc(F.PART + 500); good.write('ftypisom', 4); const id = await send(good); assert.equal((await call('/demo/done', { id }, u.c)).s, 200); assert.equal((await call('/applications', { ...app, demo_file: id }, z.c)).s, 400); assert.equal((await call('/applications', { ...app }, u.c)).s, 400); assert.equal((await call('/applications', { ...app, demo_file: id }, u.c)).s, 200);
  const p = await one('SELECT id FROM applications WHERE user_id=$1', [u.id]), play = c => fetch(O + '/api/admin/demo/' + p.id, { headers: { Cookie: c }, redirect: 'manual' }); assert.equal((await play(u.c)).status, 403); const r = await play(a.c); assert.equal(r.status, 302); assert.equal((await fetch(r.headers.get('location'))).headers.get('content-type'), 'video/mp4');
  await q('DELETE FROM applications WHERE id=$1', [p.id]); await F.sweep(); assert.equal((await one('SELECT count(*)::int n FROM uploads WHERE id=$1', [id])).n, 0); assert.ok(!store.has('/b/demos/' + id)); s3.closeAllConnections(); s3.close();
});
const staff = async (n, role) => { const u = await user(n, role); await q('UPDATE sessions SET mfa=true WHERE user_id=$1', [u.id]); return u; };
test('team roles: each role sees only its own sections; team and audit are for the Super Admin only', async () => {
  const sa = await user('sa1', 'admin'), ops = await staff('opsr', 'ops'), fin = await staff('finr', 'finance'), rev = await staff('revr', 'reviewer'), sup = await staff('supr', 'support');
  const o = await call('/admin', null, ops.c), f = await call('/admin', null, fin.c), r = await call('/admin', null, rev.c);
  assert.equal(o.s, 200); assert.equal(o.j.totals.sales, null); assert.equal(o.j.refunds.length, 0); assert.equal(o.j.applications.length, 0); assert.equal(o.j.settings, null); assert.equal(o.j.promos.length, 0);
  assert.notEqual(f.j.totals.sales, null); assert.equal(r.j.refunds.length, 0); assert.ok(Array.isArray(r.j.applications));
  assert.equal((await call('/admin/team', null, ops.c)).s, 403); assert.equal((await call('/admin/audit', null, fin.c)).s, 403); assert.equal((await call('/admin/team', null, sa.c)).s, 200);
  assert.equal((await call('/admin/live', null, ops.c)).s, 200); assert.equal((await call('/admin/live', null, rev.c)).s, 403);
  assert.equal((await call('/admin/orders?q=', null, ops.c)).s, 403); assert.equal((await call('/admin/orders?q=', null, fin.c)).s, 200);
  assert.equal((await call('/admin/promo', { code: 'STAFF1', off: 10, uses: 1, days: 1 }, ops.c)).s, 403);
  assert.equal((await call('/admin/people?q=', null, sup.c)).s, 200); assert.equal((await call('/admin/people', { id: sa.id, ban: true }, sup.c)).s, 403, 'support cannot block');
  const me = (await call('/auth/me', null, ops.c)).j.user; assert.ok(me.perms.includes('shows') && !me.perms.includes('money'));
  // invite: a single-use reset link, never Super Admin
  assert.equal((await call('/admin/team/invite', { email: 'new.ops@t.co.za', name: 'New Ops', role: 'admin' }, sa.c)).s, 400, 'nobody is invited as Super Admin');
  assert.equal((await call('/admin/team/invite', { email: 'new.ops@t.co.za', name: 'New Ops', role: 'ops' }, sa.c)).s, 200);
  const made = await one("SELECT role,verified FROM users WHERE email='new.ops@t.co.za'"); assert.equal(made.role, 'ops'); assert.equal(made.verified, false);
  assert.equal((await call('/admin/team/invite', { email: 'new.ops@t.co.za', name: 'Again', role: 'ops' }, sa.c)).s, 409);
  // roles: change, remove, and the old session stops working at once
  assert.equal((await call('/admin/team/role', { id: sa.id, role: 'fan' }, sa.c)).s, 409, 'you cannot change your own role');
  assert.equal((await call('/admin/team/role', { id: ops.id, role: 'fan' }, ops.c)).s, 403);
  assert.equal((await call('/admin/team/role', { id: ops.id, role: 'support' }, sa.c)).s, 200);
  assert.equal((await call('/admin', null, ops.c)).s, 401, 'a role change signs the person out everywhere');
  assert.equal((await one('SELECT role FROM users WHERE id=$1', [ops.id])).role, 'support');
  assert.equal((await call('/admin/team/role', { id: ops.id, role: 'ops' }, sa.c)).s, 200); // an admin cannot be moved, and a performer is refused
  const dj = await user('djteam', 'dj'); assert.equal((await call('/admin/team/role', { id: dj.id, role: 'ops' }, sa.c)).s, 409);
  // audit trail shows the invite and the role change
  const log = (await call('/admin/audit?action=team_invited', null, sa.c)).j.rows; assert.ok(log.some(x => x.action === 'team_invited'));
  assert.ok((await call('/admin/audit', null, sa.c)).j.rows.some(x => x.action === 'team_role'));
});
test('money: sales split 65/35 in a ledger that cannot be edited; refunds reverse their share', async () => {
  const sa = await user('sa-m', 'admin'), dj = await user('djm', 'dj'), fan = await user('fanm'), e = await event({ dj: dj.id }); await q('UPDATE events SET price_vip=80000 WHERE id=$1', [e]);
  assert.equal((await call('/orders', { event: e, tier: 'vip' }, fan.c)).s, 200);
  const o = await one('SELECT id FROM orders WHERE user_id=$1 AND event_id=$2', [fan.id, e]), [s1] = await q("SELECT gross,performer,platform FROM ledger WHERE kind='sale' AND order_id=$1", [o.id]);
  assert.deepEqual([s1.gross, s1.performer, s1.platform], [80000, 52000, 28000], 'R800 VIP: performer 65% (R520), Livecrest 35% (R280)');
  await assert.rejects(q("UPDATE ledger SET gross=1 WHERE kind='sale'"), /append-only/); await assert.rejects(q("DELETE FROM ledger WHERE kind='sale'"), /append-only/);
  const [rf0] = await q(`INSERT INTO refunds(id,order_id,event_id,amount,why) VALUES(gen_random_uuid(),$1,$2,5000,'test') RETURNING id`, [o.id, e]), [rf] = await q('SELECT gross,performer,platform FROM ledger WHERE ref=$1', ['refund:' + rf0.id]);
  assert.deepEqual([rf.gross, rf.performer, rf.platform], [-5000, -3250, -1750], 'a R50 refund takes back R32.50 and R17.50');
  await q(`UPDATE events SET status='ended', starts_at=now()-interval '3 days', ends_at=now()-interval '2 days' WHERE id=$1`, [e]);
  const pay = await one('SELECT id,status FROM payouts WHERE event_id=$1', [e]); assert.equal(pay.status, 'waiting');
  assert.equal((await call('/admin/payout/approve', { id: pay.id }, sa.c)).s, 409, 'held for 7 days after the show');
  await q(`UPDATE events SET starts_at=now()-interval '9 days', ends_at=now()-interval '8 days' WHERE id=$1`, [e]);
  assert.equal((await call('/admin/payout/approve', { id: pay.id }, sa.c)).s, 409, 'refund still open');
  await q("UPDATE refunds SET status='done' WHERE order_id=$1", [o.id]);
  assert.equal((await call('/admin/payout/approve', { id: pay.id }, sa.c)).s, 409, 'no bank details yet');
  assert.equal((await call('/studio/payout-account', { holder: 'Thami Test', bank: 'FNB', account: '1234567890' }, dj.c)).j.masked, '•••• 7890');
  const acc = await one('SELECT account_enc FROM payout_accounts WHERE user_id=$1', [dj.id]); assert.notEqual(acc.account_enc, '1234567890', 'the account number is stored encrypted');
  assert.equal((await call('/admin/payout/approve', { id: pay.id }, sa.c)).j.status, 'approved');
  assert.equal((await call('/admin/payout/paid', { id: pay.id, bank_ref: 'EFT-T1' }, sa.c)).s, 200);
  assert.equal((await call('/admin/payout/paid', { id: pay.id, bank_ref: 'EFT-T1' }, sa.c)).s, 409, 'a paid payout cannot be paid twice');
  const money = (await call('/admin/money', null, sa.c)).j, row = money.shows.find(x => x.id === e);
  assert.deepEqual([row.gross, row.performer, row.platform, row.payout_status, row.bank_ref], [75000, 48750, 26250, 'paid', 'EFT-T1']);
  const fin = await staff('fin-m', 'finance'); assert.equal((await call('/admin/money', null, fin.c)).s, 403, 'finance cannot open the money screen');
  const csv = await fetch(O + '/api/admin/money/export', { headers: { Cookie: sa.c } }); assert.equal(csv.status, 200); assert.match(await csv.text(), /Entry,Date,Type/);
});
test('money: a large payout needs a second Super Admin, and one person cannot approve twice', async () => {
  const { cfg } = await import('../server/config.js'), old = cfg.payout.secondAbove; cfg.payout.secondAbove = 5000;
  try {
    const a1 = await user('sa-x1', 'admin'), a2 = await user('sa-x2', 'admin'), dj = await user('djbig', 'dj'), fan = await user('fanbig'), e = await event({ dj: dj.id });
    await call('/orders', { event: e, tier: 'vip' }, fan.c); await q(`UPDATE events SET status='ended', starts_at=now()-interval '9 days', ends_at=now()-interval '8 days' WHERE id=$1`, [e]);
    await call('/studio/payout-account', { holder: 'Big Artist', bank: 'Capitec', account: '9876543210' }, dj.c);
    const p = await one('SELECT id FROM payouts WHERE event_id=$1', [e]);
    assert.equal((await call('/admin/payout/approve', { id: p.id }, a1.c)).j.status, 'needs_second');
    assert.equal((await call('/admin/payout/approve', { id: p.id }, a1.c)).s, 409, 'the same person cannot approve twice');
    assert.equal((await call('/admin/payout/approve', { id: p.id }, a2.c)).j.status, 'approved');
    assert.equal((await one('SELECT status FROM payouts WHERE id=$1', [p.id])).status, 'approved');
  } finally { cfg.payout.secondAbove = old; }
});
