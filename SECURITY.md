# How Livecrest is protected

| Attack | Protection |
|---|---|
| Stolen or guessed passwords | scrypt hashing, limits per account and address, two-step codes that work once, required for the control room |
| Stolen sessions | HttpOnly, Secure cookies; only a hash is stored; sign out everywhere; admin sessions end after 12 hours |
| Finding out who has an account | Same answer for known and unknown emails |
| Requests forged from other sites | Exact Origin check plus a custom header, SameSite cookies; Origin check on live chat |
| Script injection | Strict Content-Security-Policy without inline scripts, all text escaped |
| SQL injection | Every value is a query parameter |
| Changing prices or overselling | Prices only from the database, seats counted under a row lock |
| Fake payments | Signed webhooks with a time limit, then the payment is checked with Paystack; amount and currency must match; repeats do nothing |
| Ticket sharing | One ticket plays on one signed-in device; a moving name mark on screen; signed video links that end after 1 hour |
| Watching without a VIP ticket | The video link is never sent to standard tickets; they get a separate feed with no picture in it |
| Shared listening links | Each link belongs to one ticket and one place, dies when a new one is made, and gives each piece of sound out only a few times |
| TV codes | Six characters, one use, 10 minutes, limited tries; the TV never sees a password |
| Voice messages | VIP only, real audio files up to 700 KB, heard only by the performer and admins, deleted after a day |
| Unwanted people | Block works both ways across profiles, posts and comments; the blocked person is not told |
| Double refunds | A refund is claimed before it is sent, and never sent again by itself if Paystack's answer is lost |
| Notification abuse | Phones can only be registered at the browser makers' own push servers |
| Privacy | Email, tickets and money are never shown on a profile; members can download their data or delete the account |
| Stolen stream keys | AES-256-GCM in the database, shown only to that performer, every view is logged |
| Harmful uploads | Photos must be real JPEGs up to 600 KB; metadata and trailing data are removed |
| Spam and abuse | Limits, no links, mute, remove, report |

Not covered: screen recording cannot be stopped, a signed video link can be passed on until it ends, and large traffic floods need a service such as Cloudflare in front. No system is unhackable. Before taking serious money, have an independent security tester check the live site.

Keep dependencies current (`npm audit`), restrict who has the Railway, Paystack and Cloudflare logins, and turn on two-step sign-in for all three.

## Show rescue, fan on air and song log

- A failed or unclear signal check never ends a show and never starts a refund. Refunds are only listed; an admin sends each one.
- A voice message is played to a show only if its sender ticked the box, once, and can then be fetched for two minutes by ticket holders of that show only.
- The song log download is for admins only, is written to the audit log, and cells that look like formulas are made plain text.
