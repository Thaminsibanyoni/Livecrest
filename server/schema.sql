CREATE TABLE IF NOT EXISTS users(
 id uuid PRIMARY KEY, email text UNIQUE NOT NULL, name text NOT NULL, pass text NOT NULL,
 role text NOT NULL DEFAULT 'fan' CHECK(role IN('fan','dj','admin')), verified boolean NOT NULL DEFAULT false,
 totp text, totp_on boolean NOT NULL DEFAULT false, totp_last bigint NOT NULL DEFAULT 0,
 fails int NOT NULL DEFAULT 0, locked_until timestamptz, banned boolean NOT NULL DEFAULT false,
 created_at timestamptz NOT NULL DEFAULT now());
CREATE TABLE IF NOT EXISTS sessions(
 hash text PRIMARY KEY, user_id uuid NOT NULL REFERENCES users ON DELETE CASCADE,
 mfa boolean NOT NULL DEFAULT false, expires_at timestamptz NOT NULL, seen_at timestamptz NOT NULL DEFAULT now());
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
 status text NOT NULL DEFAULT 'draft' CHECK(status IN('draft','onsale','live','ended')),
 lineup jsonb NOT NULL DEFAULT '[]', series uuid, series_name text, stream_uid text, stream_secret text, paid_out_at timestamptz, CHECK(ends_at>starts_at));
CREATE TABLE IF NOT EXISTS orders(
 id uuid PRIMARY KEY, user_id uuid NOT NULL REFERENCES users, event_id uuid NOT NULL REFERENCES events,
 tier text NOT NULL CHECK(tier IN('std','vip')), amount int NOT NULL, status text NOT NULL DEFAULT 'pending'
 CHECK(status IN('pending','paid','expired','refund_due','refunded')), hold_until timestamptz NOT NULL,
 created_at timestamptz NOT NULL DEFAULT now(), paid_at timestamptz);
-- One order can cover several nights (a 4-night pass), so seats are held per night.
CREATE TABLE IF NOT EXISTS seats(order_id uuid NOT NULL REFERENCES orders, event_id uuid NOT NULL REFERENCES events, tier text NOT NULL, share int NOT NULL, PRIMARY KEY(order_id,event_id));
CREATE INDEX IF NOT EXISTS seats_event ON seats(event_id,tier);
CREATE TABLE IF NOT EXISTS posts(id uuid PRIMARY KEY, user_id uuid NOT NULL REFERENCES users ON DELETE CASCADE, author text NOT NULL, body text NOT NULL,
 event_id uuid REFERENCES events, photo bytea, hidden boolean NOT NULL DEFAULT false, created_at timestamptz NOT NULL DEFAULT now());
CREATE INDEX IF NOT EXISTS posts_new ON posts(created_at DESC);
CREATE TABLE IF NOT EXISTS likes(post_id uuid NOT NULL REFERENCES posts ON DELETE CASCADE, user_id uuid NOT NULL REFERENCES users ON DELETE CASCADE, PRIMARY KEY(post_id,user_id));
CREATE TABLE IF NOT EXISTS comments(id uuid PRIMARY KEY, post_id uuid NOT NULL REFERENCES posts ON DELETE CASCADE, user_id uuid NOT NULL REFERENCES users ON DELETE CASCADE, name text NOT NULL, body text NOT NULL, created_at timestamptz NOT NULL DEFAULT now());
CREATE INDEX IF NOT EXISTS comments_post ON comments(post_id,created_at);
CREATE TABLE IF NOT EXISTS reports(post_id uuid NOT NULL REFERENCES posts ON DELETE CASCADE, user_id uuid NOT NULL REFERENCES users ON DELETE CASCADE, PRIMARY KEY(post_id,user_id));
CREATE TABLE IF NOT EXISTS tickets(
 id uuid PRIMARY KEY, order_id uuid NOT NULL REFERENCES orders, user_id uuid NOT NULL REFERENCES users,
 event_id uuid NOT NULL REFERENCES events, tier text NOT NULL, revoked boolean NOT NULL DEFAULT false,
 seat_session text, seat_until timestamptz, play_key text, UNIQUE(user_id,event_id));
CREATE TABLE IF NOT EXISTS messages(
 id uuid PRIMARY KEY, event_id uuid NOT NULL REFERENCES events, user_id uuid NOT NULL REFERENCES users,
 name text NOT NULL, dj boolean NOT NULL, body text NOT NULL, created_at timestamptz NOT NULL DEFAULT now());
CREATE TABLE IF NOT EXISTS tv_links(code text PRIMARY KEY, secret text UNIQUE NOT NULL, ticket_id uuid REFERENCES tickets ON DELETE CASCADE, play_key text, expires_at timestamptz NOT NULL);
CREATE TABLE IF NOT EXISTS voices(id uuid PRIMARY KEY, event_id uuid NOT NULL REFERENCES events, user_id uuid NOT NULL REFERENCES users ON DELETE CASCADE, name text NOT NULL, kind text NOT NULL, sound bytea NOT NULL, created_at timestamptz NOT NULL DEFAULT now());
CREATE TABLE IF NOT EXISTS mutes(event_id uuid REFERENCES events, user_id uuid REFERENCES users, PRIMARY KEY(event_id,user_id));
CREATE TABLE IF NOT EXISTS audit(id bigserial PRIMARY KEY, user_id uuid, action text NOT NULL, detail jsonb, ip text, at timestamptz NOT NULL DEFAULT now());
