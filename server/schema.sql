CREATE TABLE IF NOT EXISTS users(
 id uuid PRIMARY KEY, email text UNIQUE NOT NULL, name text NOT NULL, pass text NOT NULL,
 role text NOT NULL DEFAULT 'fan' CHECK(role IN('fan','dj','admin')), verified boolean NOT NULL DEFAULT false,
 totp text, totp_on boolean NOT NULL DEFAULT false, totp_last bigint NOT NULL DEFAULT 0,
 handle text UNIQUE CHECK(handle ~ '^[a-z0-9_]{3,24}$'), bio text NOT NULL DEFAULT '', town text NOT NULL DEFAULT '', photo bytea, prefs jsonb NOT NULL DEFAULT '{}', banned boolean NOT NULL DEFAULT false,
 created_at timestamptz NOT NULL DEFAULT now());
CREATE TABLE IF NOT EXISTS sessions(
 hash text PRIMARY KEY, user_id uuid NOT NULL REFERENCES users ON DELETE CASCADE,
 mfa boolean NOT NULL DEFAULT false, expires_at timestamptz NOT NULL, seen_at timestamptz NOT NULL DEFAULT now(), id uuid NOT NULL DEFAULT gen_random_uuid(), agent text NOT NULL DEFAULT '', ip text NOT NULL DEFAULT '');
CREATE TABLE IF NOT EXISTS mail_tokens(
 hash text PRIMARY KEY, user_id uuid NOT NULL REFERENCES users ON DELETE CASCADE,
 kind text NOT NULL CHECK(kind IN('verify','reset')), expires_at timestamptz NOT NULL);
CREATE TABLE IF NOT EXISTS applications(
 id uuid PRIMARY KEY, user_id uuid NOT NULL REFERENCES users ON DELETE CASCADE, stage_name text NOT NULL,
 kind text NOT NULL DEFAULT 'DJ' CHECK(kind IN('DJ','Artist','Band')),
 province text NOT NULL, town text NOT NULL, genre text NOT NULL, demo_url text NOT NULL, tracklist text NOT NULL,
 followers int NOT NULL, original boolean NOT NULL, about text NOT NULL, scores jsonb, total int,
 status text NOT NULL DEFAULT 'pending' CHECK(status IN('pending','approved','declined')),
 created_at timestamptz NOT NULL DEFAULT now());
CREATE UNIQUE INDEX IF NOT EXISTS one_pending ON applications(user_id) WHERE status='pending';
CREATE TABLE IF NOT EXISTS events(
 id uuid PRIMARY KEY, slug text UNIQUE NOT NULL, title text NOT NULL, dj_id uuid REFERENCES users, dj_name text NOT NULL,
 genre text NOT NULL, town text NOT NULL, blurb text NOT NULL, bpm int NOT NULL CHECK(bpm BETWEEN 60 AND 200),
 starts_at timestamptz NOT NULL, ends_at timestamptz NOT NULL,
 price_std int NOT NULL CHECK(price_std>=0), price_vip int NOT NULL CHECK(price_vip>=0),
 cap_std int NOT NULL CHECK(cap_std>=0), cap_vip int NOT NULL CHECK(cap_vip>=0),
 status text NOT NULL DEFAULT 'draft' CHECK(status IN('draft','onsale','live','ended','cancelled')),
 lineup jsonb NOT NULL DEFAULT '[]', series uuid, series_name text, stream_uid text, stream_secret text, paid_out_at timestamptz, dj_share real, reminded boolean NOT NULL DEFAULT false, CHECK(ends_at>starts_at));
CREATE TABLE IF NOT EXISTS orders(
 id uuid PRIMARY KEY, user_id uuid NOT NULL REFERENCES users, event_id uuid NOT NULL REFERENCES events,
 tier text NOT NULL CHECK(tier IN('std','vip')), amount int NOT NULL, upgrade boolean NOT NULL DEFAULT false, promo text, status text NOT NULL DEFAULT 'pending'
 CHECK(status IN('pending','paid','expired','refund_due','refunded')), hold_until timestamptz NOT NULL,
 created_at timestamptz NOT NULL DEFAULT now(), paid_at timestamptz);
-- One order can cover several nights (a 4-week pass), so seats are held per night.
CREATE TABLE IF NOT EXISTS seats(order_id uuid NOT NULL REFERENCES orders, event_id uuid NOT NULL REFERENCES events, tier text NOT NULL, share int NOT NULL, counts boolean NOT NULL DEFAULT true, PRIMARY KEY(order_id,event_id));
CREATE INDEX IF NOT EXISTS seats_event ON seats(event_id,tier);
CREATE TABLE IF NOT EXISTS posts(id uuid PRIMARY KEY, user_id uuid NOT NULL REFERENCES users ON DELETE CASCADE, author text NOT NULL, body text NOT NULL,
 event_id uuid REFERENCES events, photo bytea, clip_uid text, ready boolean NOT NULL DEFAULT true, hidden boolean NOT NULL DEFAULT false, created_at timestamptz NOT NULL DEFAULT now());
CREATE INDEX IF NOT EXISTS posts_new ON posts(created_at DESC);
CREATE TABLE IF NOT EXISTS likes(post_id uuid NOT NULL REFERENCES posts ON DELETE CASCADE, user_id uuid NOT NULL REFERENCES users ON DELETE CASCADE, PRIMARY KEY(post_id,user_id));
CREATE TABLE IF NOT EXISTS comments(id uuid PRIMARY KEY, post_id uuid NOT NULL REFERENCES posts ON DELETE CASCADE, user_id uuid NOT NULL REFERENCES users ON DELETE CASCADE, name text NOT NULL, body text NOT NULL, created_at timestamptz NOT NULL DEFAULT now());
CREATE INDEX IF NOT EXISTS comments_post ON comments(post_id,created_at);
CREATE TABLE IF NOT EXISTS reports(post_id uuid NOT NULL REFERENCES posts ON DELETE CASCADE, user_id uuid NOT NULL REFERENCES users ON DELETE CASCADE, PRIMARY KEY(post_id,user_id));
CREATE TABLE IF NOT EXISTS tickets(
 id uuid PRIMARY KEY, order_id uuid NOT NULL REFERENCES orders, user_id uuid NOT NULL REFERENCES users,
 event_id uuid NOT NULL REFERENCES events, tier text NOT NULL, revoked boolean NOT NULL DEFAULT false,
 seat_session text, seat_until timestamptz, play_key text, given_at timestamptz, UNIQUE(user_id,event_id));
CREATE TABLE IF NOT EXISTS messages(
 id uuid PRIMARY KEY, event_id uuid NOT NULL REFERENCES events, user_id uuid NOT NULL REFERENCES users,
 name text NOT NULL, dj boolean NOT NULL, body text NOT NULL, created_at timestamptz NOT NULL DEFAULT now());
CREATE TABLE IF NOT EXISTS tv_links(code text PRIMARY KEY, secret text UNIQUE NOT NULL, ticket_id uuid REFERENCES tickets ON DELETE CASCADE, play_key text, expires_at timestamptz NOT NULL);
CREATE TABLE IF NOT EXISTS voices(id uuid PRIMARY KEY, event_id uuid NOT NULL REFERENCES events, user_id uuid NOT NULL REFERENCES users ON DELETE CASCADE, name text NOT NULL, kind text NOT NULL, sound bytea NOT NULL, created_at timestamptz NOT NULL DEFAULT now());
CREATE TABLE IF NOT EXISTS mutes(event_id uuid REFERENCES events, user_id uuid REFERENCES users, PRIMARY KEY(event_id,user_id));
CREATE TABLE IF NOT EXISTS refunds(id uuid PRIMARY KEY, order_id uuid NOT NULL REFERENCES orders, event_id uuid REFERENCES events, amount int NOT NULL CHECK(amount>0), why text NOT NULL,
 status text NOT NULL DEFAULT 'due' CHECK(status IN('due','sent','done','failed')), created_at timestamptz NOT NULL DEFAULT now(), UNIQUE(order_id,event_id));
CREATE TABLE IF NOT EXISTS promos(code text PRIMARY KEY, off int NOT NULL CHECK(off BETWEEN 1 AND 100), uses int NOT NULL CHECK(uses>0), expires_at timestamptz NOT NULL, active boolean NOT NULL DEFAULT true);
CREATE TABLE IF NOT EXISTS follows(user_id uuid NOT NULL REFERENCES users ON DELETE CASCADE, target_id uuid NOT NULL REFERENCES users ON DELETE CASCADE, created_at timestamptz NOT NULL DEFAULT now(), PRIMARY KEY(user_id,target_id), CHECK(user_id<>target_id));
CREATE INDEX IF NOT EXISTS follows_target ON follows(target_id);
CREATE TABLE IF NOT EXISTS blocks(user_id uuid NOT NULL REFERENCES users ON DELETE CASCADE, target_id uuid NOT NULL REFERENCES users ON DELETE CASCADE, PRIMARY KEY(user_id,target_id));
CREATE TABLE IF NOT EXISTS notices(id uuid PRIMARY KEY, user_id uuid NOT NULL REFERENCES users ON DELETE CASCADE, kind text NOT NULL, actor text, body text NOT NULL, link text NOT NULL DEFAULT '', once text NOT NULL, seen boolean NOT NULL DEFAULT false, created_at timestamptz NOT NULL DEFAULT now(), UNIQUE(user_id,once));
CREATE INDEX IF NOT EXISTS notices_user ON notices(user_id,created_at DESC);
CREATE TABLE IF NOT EXISTS push_subs(endpoint text PRIMARY KEY, user_id uuid NOT NULL REFERENCES users ON DELETE CASCADE, p256dh text NOT NULL, auth text NOT NULL);
CREATE TABLE IF NOT EXISTS settings(key text PRIMARY KEY, value jsonb NOT NULL);
CREATE TABLE IF NOT EXISTS audit(id bigserial PRIMARY KEY, user_id uuid, action text NOT NULL, detail jsonb, ip text, at timestamptz NOT NULL DEFAULT now());
-- Added after launch: written so that a running database gets them too.
ALTER TABLE events ADD COLUMN IF NOT EXISTS lost_at timestamptz;
ALTER TABLE events ADD COLUMN IF NOT EXISTS lost_secs int NOT NULL DEFAULT 0;
ALTER TABLE events ADD COLUMN IF NOT EXISTS back_part real NOT NULL DEFAULT 0;
ALTER TABLE events ADD COLUMN IF NOT EXISTS link_visits int NOT NULL DEFAULT 0;
ALTER TABLE orders ADD COLUMN IF NOT EXISTS via boolean NOT NULL DEFAULT false;
ALTER TABLE voices ADD COLUMN IF NOT EXISTS may_air boolean NOT NULL DEFAULT false;
ALTER TABLE voices ADD COLUMN IF NOT EXISTS aired_at timestamptz;
CREATE TABLE IF NOT EXISTS songs(id uuid PRIMARY KEY, n bigserial, event_id uuid NOT NULL REFERENCES events, artist text NOT NULL, title text NOT NULL, writer text NOT NULL DEFAULT '', own boolean NOT NULL DEFAULT false, played_at timestamptz);
CREATE INDEX IF NOT EXISTS songs_event ON songs(event_id,n);
CREATE TABLE IF NOT EXISTS uploads(id uuid PRIMARY KEY, user_id uuid NOT NULL REFERENCES users ON DELETE CASCADE, key text NOT NULL, upload text NOT NULL, size bigint NOT NULL, kind text, state text NOT NULL DEFAULT 'open' CHECK(state IN('open','ready','used')), created_at timestamptz NOT NULL DEFAULT now());
ALTER TABLE applications ADD COLUMN IF NOT EXISTS demo_file uuid;
-- Team roles for the Admin Portal (see roles.js). Re-running this keeps the list current.
ALTER TABLE users DROP CONSTRAINT IF EXISTS users_role_check;
ALTER TABLE users ADD CONSTRAINT users_role_check CHECK(role IN('fan','dj','admin','ops','reviewer','finance','support','mod','analyst'));
CREATE INDEX IF NOT EXISTS audit_at ON audit(at DESC);
-- Money (Phase 2). The ledger is append-only: a correction is a new entry, never an edit. Triggers write it from paid orders and refunds.
ALTER TABLE orders ADD COLUMN IF NOT EXISTS fee int;
CREATE TABLE IF NOT EXISTS ledger(
 id bigserial PRIMARY KEY, ref text NOT NULL UNIQUE, kind text NOT NULL CHECK(kind IN('sale','refund','fee')),
 order_id uuid REFERENCES orders, event_id uuid REFERENCES events, performer_id uuid REFERENCES users,
 gross int NOT NULL, performer int NOT NULL, platform int NOT NULL, note text NOT NULL DEFAULT '', created_at timestamptz NOT NULL DEFAULT now());
CREATE INDEX IF NOT EXISTS ledger_event ON ledger(event_id, kind);
CREATE OR REPLACE FUNCTION ledger_locked() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'The ledger is append-only. Add a correcting entry instead.'; END $$;
DROP TRIGGER IF EXISTS ledger_no_change ON ledger;
CREATE TRIGGER ledger_no_change BEFORE UPDATE OR DELETE ON ledger FOR EACH ROW EXECUTE FUNCTION ledger_locked();
CREATE OR REPLACE FUNCTION ledger_sale() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.status = 'paid' AND OLD.status IS DISTINCT FROM 'paid' THEN
    INSERT INTO ledger(ref,kind,order_id,event_id,performer_id,gross,performer,platform)
    SELECT 'sale:'||NEW.id||':'||s.event_id,'sale',NEW.id,s.event_id,e.dj_id,s.share,
      round(s.share::numeric*coalesce(e.dj_share,0.65)::numeric)::int,
      s.share-round(s.share::numeric*coalesce(e.dj_share,0.65)::numeric)::int
    FROM seats s JOIN events e ON e.id=s.event_id WHERE s.order_id=NEW.id ON CONFLICT(ref) DO NOTHING;
  END IF;
  IF NEW.fee IS NOT NULL AND OLD.fee IS DISTINCT FROM NEW.fee THEN
    INSERT INTO ledger(ref,kind,order_id,gross,performer,platform,note) VALUES('fee:'||NEW.id,'fee',NEW.id,0,0,-NEW.fee,'card fee') ON CONFLICT(ref) DO NOTHING;
  END IF;
  RETURN NEW;
END $$;
DROP TRIGGER IF EXISTS orders_ledger ON orders;
CREATE TRIGGER orders_ledger AFTER UPDATE ON orders FOR EACH ROW EXECUTE FUNCTION ledger_sale();
CREATE OR REPLACE FUNCTION ledger_refund() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE pid uuid; sh numeric; pf int;
BEGIN
  IF NEW.event_id IS NULL THEN RETURN NEW; END IF;
  SELECT e.dj_id, coalesce(e.dj_share,0.65)::numeric INTO pid, sh FROM events e WHERE e.id=NEW.event_id;
  pf := round(NEW.amount::numeric*sh)::int;
  INSERT INTO ledger(ref,kind,order_id,event_id,performer_id,gross,performer,platform,note) VALUES('refund:'||NEW.id,'refund',NEW.order_id,NEW.event_id,pid,-NEW.amount,-pf,-NEW.amount+pf,NEW.why) ON CONFLICT(ref) DO NOTHING;
  RETURN NEW;
END $$;
DROP TRIGGER IF EXISTS refunds_ledger ON refunds;
CREATE TRIGGER refunds_ledger AFTER INSERT ON refunds FOR EACH ROW EXECUTE FUNCTION ledger_refund();
-- Paid before this change: write the same rows once, skipping any already there.
INSERT INTO ledger(ref,kind,order_id,event_id,performer_id,gross,performer,platform)
  SELECT 'sale:'||o.id||':'||s.event_id,'sale',o.id,s.event_id,e.dj_id,s.share,
    round(s.share::numeric*coalesce(e.dj_share,0.65)::numeric)::int, s.share-round(s.share::numeric*coalesce(e.dj_share,0.65)::numeric)::int
  FROM seats s JOIN orders o ON o.id=s.order_id JOIN events e ON e.id=s.event_id WHERE o.status IN('paid','refunded') ON CONFLICT(ref) DO NOTHING;
INSERT INTO ledger(ref,kind,order_id,event_id,performer_id,gross,performer,platform,note)
  SELECT 'refund:'||r.id,'refund',r.order_id,r.event_id,e.dj_id,-r.amount,-round(r.amount::numeric*coalesce(e.dj_share,0.65)::numeric)::int,
    -r.amount+round(r.amount::numeric*coalesce(e.dj_share,0.65)::numeric)::int,r.why
  FROM refunds r JOIN events e ON e.id=r.event_id WHERE r.event_id IS NOT NULL ON CONFLICT(ref) DO NOTHING;
-- Payouts: one per show, opened when the show ends. The amount is the performer's share at approval, then kept.
CREATE TABLE IF NOT EXISTS payouts(
 id uuid PRIMARY KEY, event_id uuid NOT NULL UNIQUE REFERENCES events, performer_id uuid REFERENCES users,
 status text NOT NULL DEFAULT 'waiting' CHECK(status IN('waiting','needs_second','approved','paid','failed','rejected')),
 amount int, approved_by uuid REFERENCES users, approved_at timestamptz, second_by uuid REFERENCES users,
 paid_at timestamptz, bank_ref text, note text NOT NULL DEFAULT '', created_at timestamptz NOT NULL DEFAULT now(), updated_at timestamptz NOT NULL DEFAULT now());
CREATE UNIQUE INDEX IF NOT EXISTS payouts_bank_ref ON payouts(bank_ref) WHERE bank_ref IS NOT NULL;
CREATE TABLE IF NOT EXISTS payout_accounts(
 user_id uuid PRIMARY KEY REFERENCES users ON DELETE CASCADE, holder text NOT NULL, bank text NOT NULL,
 account_enc text NOT NULL, masked text NOT NULL, updated_at timestamptz NOT NULL DEFAULT now());
CREATE OR REPLACE FUNCTION payout_open() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN INSERT INTO payouts(id,event_id,performer_id) VALUES(gen_random_uuid(),NEW.id,NEW.dj_id) ON CONFLICT(event_id) DO NOTHING; RETURN NEW; END $$;
DROP TRIGGER IF EXISTS events_payout ON events;
CREATE TRIGGER events_payout AFTER UPDATE OF status ON events FOR EACH ROW WHEN (NEW.status='ended' AND OLD.status IS DISTINCT FROM 'ended') EXECUTE FUNCTION payout_open();
INSERT INTO payouts(id,event_id,performer_id,status,paid_at)
  SELECT gen_random_uuid(),id,dj_id,CASE WHEN paid_out_at IS NOT NULL THEN 'paid' ELSE 'waiting' END,paid_out_at FROM events WHERE status='ended' ON CONFLICT(event_id) DO NOTHING;
