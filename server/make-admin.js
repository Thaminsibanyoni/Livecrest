// First admin: register and confirm your email on the site, then run: npm run admin -- you@example.com
import { q, close } from './db.js';
const r = await q(`UPDATE users SET role='admin' WHERE email=$1 AND verified RETURNING id`, [String(process.argv[2] || '').toLowerCase()]);
if (r[0]) await q('DELETE FROM sessions WHERE user_id=$1', [r[0].id]);
console.log(r.length ? 'Done. Sign in and turn on two-step sign-in to open the control room.' : 'No confirmed account with that email.'); await close();
