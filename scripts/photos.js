// Runs while the site is built. Fetches the real photos and saves them with the site, so visitors never contact Pexels.
// Free for commercial use, no credit needed: https://www.pexels.com/license/ . Do not suggest that the people shown endorse or play on Livecrest.
// If a photo cannot be fetched, the drawn picture with the same name stays in place and the build carries on.
import { writeFile } from 'node:fs/promises';
const P = [['p-stage', 1105666, 1600, 1000], ['p-stage-s', 1105666, 960, 640], ['p-beach', 2880793, 1600, 1067], ['p-beach-s', 2880793, 1100, 733], ['p-share2', 2880793, 1200, 630], ['p-deck', 16756716, 1200, 1700], ['p-mixer', 2111016, 1200, 800], ['p-mixer-s', 2111016, 640, 427], ['p-singer', 3867522, 1200, 800], ['p-singer-s', 3867522, 640, 427], ['p-home-s', 19482600, 640, 640]];
let ok = 0;
for (const [name, id, w, h] of P) try {
  const r = await fetch(`https://images.pexels.com/photos/${id}/pexels-photo-${id}.jpeg?auto=compress&cs=tinysrgb&fit=crop&w=${w}&h=${h}`, { signal: AbortSignal.timeout(20000) }), b = Buffer.from(await r.arrayBuffer());
  if (!r.ok || b.length < 5000 || b[0] !== 0xff || b[1] !== 0xd8) throw Error('not a photo: ' + r.status);
  await writeFile(new URL(`../public/img/${name}.jpg`, import.meta.url), b); ok++;
} catch (e) { console.error(name, e.message); }
console.log(`${ok} of ${P.length} photos ready`);
