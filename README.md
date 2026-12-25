# Livecrest

Ticketed live shows for DJs, artists and bands: a concert stage, standard and VIP tickets, live comments and hearts, a social feed, weekly shows with 4-week passes, a performer studio and a control room.

## Try it on a computer

    npm install
    npm start

Open http://localhost:3000. Without settings it uses a temporary built-in database, prints emails in the terminal and confirms tickets without payment. Data disappears when it stops. `npm test` runs the security and money tests.

## Change the look

The theme is `src/app.css`, built with Tailwind CSS. Edit it and run `npm run css`, which writes `public/app.css`.

## Go live

1. Railway: new project, deploy this GitHub repository (it builds the `Dockerfile`, which includes ffmpeg), then add a Postgres database. In the service set `DATABASE_URL` to `${{Postgres.DATABASE_URL}}`, the health check path to `/healthz`, one replica only (live chat is kept in one server's memory), and serverless sleep off. Turn on database backups.
2. Fill in the settings listed in `.env.example`.
3. Paystack: finish business verification, create a webhook signing secret, and set the webhook address to `https://your-domain/hooks/paystack`.
4. Resend: verify your domain so ticket emails arrive.
5. Cloudflare Stream: create an API token with Stream edit rights, then call `POST /accounts/ACCOUNT/stream/keys` once and save `id` and `pem`.
6. Set `ADMIN_EMAIL` to your own address before you register. Register and confirm it: a second email lets you choose your password, and that makes the account the first admin. Sign in at `/admin` (the site never links to it) and turn on two-step sign-in under Settings. (`npm run admin -- you@example.com` in the Railway shell does the same.)
7. Do a full rehearsal: real card payment, stream from OBS, watch on a phone on mobile data.

## What talks to what

- **Tickets:** price check, promo code, Paystack, ticket, notification, email. Upgrades pay only the difference. A ticket can be given once, before the show.
- **Cancelling a show** stops its tickets, tells everyone and lists each refund under Money. Refund sends it through Paystack; the customer is told when Paystack confirms. In Paystack, switch on the `refund.processed` and `refund.failed` events.
- **Going live:** the performer's stream is made when they first open their key. Go live works only when the stream is really arriving, then ticket holders and followers are told.
- **Notifications:** saved for the bell, sent at once to open pages, and to phones that allowed it (needs the VAPID keys). An hour before each show, ticket holders are reminded.
- **Clips** go straight from the phone to Cloudflare Stream and appear when ready.
- **Admin, Settings** changes the performer share for new shows, the 4-week discount, the lowest Listen and VIP prices and prices per hour, the site message and whether demos are open.

## Before the first sale

The Terms, Privacy and Refunds pages (`public/info.js`) are drafts written for this product. Have a South African lawyer check them, fill in the company details in the settings, and register the information officer with the Information Regulator.

## Run a show

Control room: approve a demo, book the show (once or weekly), put it on sale, set up the stream. The performer opens Studio, copies the stream key into OBS and presses Go live.

If a payment lands after the last seat is gone, it shows under Refunds due. Refund it in Paystack first, then mark it.

## Limits to know

- Standard tickets hear a sound-only feed that the server takes from the video stream with `ffmpeg`, copied without a second compression. `ffmpeg` must be on the server: the Admin portal shows if it is. The sound can only be as good as what the video service passes on, so run Test my sound and listen on good speakers before selling tickets.
- Sound goes out through this server: about 60 to 115 MB per listener per hour. Check the hosting plan's data allowance before a big night.
- Run one server instance. Live comments and rate limits are kept in its memory. Load-test before a big night.
- The video provider was written from its documentation and has not been tested with a real account. Check signed playback of a live input first.
- The pictures in `public/img` are original 3D renders made for this project. Each show gets one from its title and style (see `pic` in `public/app.js`).
- Change the name: `APP_NAME` for emails, and the word Livecrest in `public/index.html` and `public/app.js`.
- `preview/demo.js` is only for the preview page. The server never serves it.
