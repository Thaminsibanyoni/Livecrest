// All settings come from the environment. In production the server refuses to start with a weak setup.
const e = process.env;
export const prod = e.NODE_ENV === 'production';
export const cfg = {
  name: (e.APP_NAME || 'Livecrest').replace(/[^\w ]/g, ''),
  port: Number(e.PORT || 3000),
  origin: (e.APP_ORIGIN || 'http://localhost:3000').replace(/\/$/, ''),
  db: e.DATABASE_URL, dbCa: e.DATABASE_CA,
  key: Buffer.from(e.ENCRYPTION_KEY || (prod ? '' : '00'.repeat(32)), 'hex'),
  proxies: Number(e.TRUST_PROXY || 0),
  paystack: e.PAYSTACK_SECRET_KEY, paystackHook: e.PAYSTACK_WEBHOOK_SECRET,
  admin: (e.ADMIN_EMAIL || '').trim().toLowerCase(),
  resend: e.RESEND_API_KEY, mailFrom: e.MAIL_FROM,
  cf: { account: e.CF_ACCOUNT_ID, token: e.CF_API_TOKEN, customer: e.CF_CUSTOMER_CODE, kid: e.CF_SIGNING_KEY_ID, pem: e.CF_SIGNING_KEY_PEM },
  s3: { endpoint: e.S3_ENDPOINT, bucket: e.S3_BUCKET, region: e.S3_REGION, id: e.S3_ACCESS_KEY_ID, secret: e.S3_SECRET_ACCESS_KEY, path: e.S3_PATH_STYLE === '1' },
  company: { name: e.COMPANY_NAME, reg: e.COMPANY_REG, address: e.COMPANY_ADDRESS, phone: e.COMPANY_PHONE, email: e.SUPPORT_EMAIL, officer: e.INFORMATION_OFFICER },
  vapid: { pub: e.VAPID_PUBLIC_KEY, key: e.VAPID_PRIVATE_KEY },
  // These can be changed in the Admin portal.
  djShare: 0.65, passOff: 0.2, 
  // Lowest prices, in cents. Listen: R25 an hour, never under R100. VIP: R200 an hour, never under R800.
  stdMin: 10000, stdHour: 2500, vipMin: 80000, vipHour: 20000,
  notice: '', demos: true,
  // Payouts: a show can be paid this many days after it ends, and a payout of R20 000 or more needs a second Super Admin.
  payout: { holdDays: 7, secondAbove: 2000000 },
};
if (cfg.key.length !== 32) throw Error('ENCRYPTION_KEY must be 64 hex characters. Make one with: openssl rand -hex 32');
if (prod) {
  const miss = ['DATABASE_URL', 'APP_ORIGIN'].filter(k => !e[k]);
  if (miss.length) throw Error('Missing settings: ' + miss.join(', '));
  if (!cfg.origin.startsWith('https://')) throw Error('APP_ORIGIN must use https in production');
}
// Without email nobody can confirm an account, so sign-up stays closed until both settings are there.
export const mailOn = !prod || !!(cfg.resend && cfg.mailFrom);
export const floor = (tier, hours) => Math.max(cfg[tier + 'Min'], cfg[tier + 'Hour'] * hours);
