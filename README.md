# retitle

Transcript-based titles for YouTube videos that have no community title yet.

[DeArrow](https://dearrow.ajay.app) replaces clickbait titles with accurate ones written
by its community. Most videos never get one: too new, too old or too obscure. retitle fills
that gap. When a client has asked DeArrow and found nothing, it asks a retitle server, which
reads the video's transcript and has a small language model write a title that follows the
DeArrow title guidelines: say what the video is, in sentence case, without bait.

retitle is not affiliated with DeArrow. Generated titles are shown to the person who asked
and are never submitted to DeArrow. A title is never generated for a video that already has
a community title.

## How it works

1. The client looks the video up by hash prefix (`GET /v1/titles/{prefix}`). The server
   returns every title it holds under that prefix, so it does not learn which video the
   client is showing.
2. On a miss the client asks for a title (`POST /v1/titles`). The server:
   - checks DeArrow itself, by hash prefix, and stops if a community title exists;
   - fetches the video's details and stops unless the video is public (not private, not
     unlisted, not a running or upcoming live stream);
   - stops for a Short (three minutes or less and square or taller): Shorts never get a
     title, and neither does a video that short whose shape could not be read;
   - downloads the caption track (the creator's captions, or YouTube's automatic ones);
   - asks the model for a title, validates the answer (sentence case, no shouting, no bait,
     no emoji) and stores it.
3. The next lookup, by anyone, is served from the store.

The whole round trip is usually about a second. The full contract is in
[docs/protocol.md](docs/protocol.md).

### When YouTube turns the server away

YouTube often answers a data centre with "Sign in to confirm you're not a bot". The server
does not try to get around that. It stops asking for a while (longer each time), answers
`need`, and puts the video on a short waiting list. Two kinds of client can then supply what
the server could not fetch, the video's details and its caption text:

- the app that asked, reading the video signed out on the phone it runs on;
- a fetcher: a small container on a home connection that works through the waiting list,
  one video a minute. It lives in [fetcher/](fetcher/).

Either way the server still does the rest itself: the DeArrow check, the public-only rules,
the model and the validation. A supplier is trusted to report a video truthfully, so that
role is given per token.

### Titles ahead of time

A server can also prepare titles before anyone asks. People add channels on the `/connect`
page, by pasting links or a subscriptions export, or by connecting their YouTube account
(read-only), which the server then re-reads once a day. The server subscribes to those
channels' upload notifications and queues each new public video, behind anything a person
is waiting for and under its own daily cap.

Watch Later and watch history cannot be read through YouTube's API, so they are not part of
this.

## Privacy

- Lookups are k-anonymous: the server sees 4 hex characters of a hash, never a video id.
  Entries are keyed by hash, so a response does not list video ids either.
- A video id reaches the server only when a title has to be generated. It is never stored
  or logged together with a token or an address.
- Only public videos are titled. Unlisted and private videos are refused. When a client
  supplies a video, that check rests on what the client reported, which is why supplying
  needs a trusted token.
- The person who runs a server can see which videos a title was asked for. Each run is
  recorded for the `/admin` page: the result, the model, tokens and timings, and for a
  public video its original title, channel and the caption text the title was written from
  (the text is deleted after `TRANSCRIPT_DAYS`, 90 by default, the record after a year). A
  run never says who asked:
  no token, account or address is stored with a video. For an unlisted or private video
  only the refusal is kept.
- The channel list behind "titles ahead of time" is one shared list. It does not record who
  added a channel, and nothing connects it to a token or an account.
- Connecting a YouTube account stores one thing: an encrypted token that lets the server
  re-read that account's subscriptions. No name, address or account id is kept. Disconnecting
  on `/connect` revokes the token at Google and deletes it; `/privacy` on a running server
  says the same in full.
- A fetcher is handed the ids of videos other people are waiting for. Run it yourself, or
  give that role only to someone you would trust with that list.
- What this does not hide: someone who already knows a video id can tell whether the server
  holds a title for it. That means the video appeared in some user's feed at some point; it
  does not say whose, or that it was watched.

## Access

A server runs in one of two modes:

- Invite mode (default): every request needs a bearer token created on the server's
  `/admin` page.
- Public mode (`PUBLIC_MODE=true`): lookups and requests need no token, under per-address
  and daily limits. Supplying still needs a token.

A token has a role: `reader` (look up and ask), `supplier` (also supply videos the server
could not read) or `fetcher` (also work through the waiting list). New tokens are readers;
make your own phone a supplier on the admin page.

## Running your own

retitle is a single Cloudflare Worker with one SQLite Durable Object. No database to
create, no other services.

1. Fork this repository and change `routes` in `wrangler.jsonc` to a hostname on your own
   zone (or remove `routes` and set `workers_dev` to `true`).
2. Connect the repository to Cloudflare Workers Builds (build command `npm run build`,
   deploy command `npx wrangler deploy`), or run `npx wrangler deploy` yourself.
3. Set the secrets you need (`npx wrangler secret put <NAME>`):
   - `ADMIN_TOKEN`: a long random string; the bearer token for `/admin`. Leave it out when
     `/admin` sits behind Cloudflare Access (below).
   - `ANTHROPIC_API_KEY`: optional. With it, Claude Haiku writes the titles and Workers AI
     is the fallback.
   - `ACCESS_TEAM_DOMAIN` and `ACCESS_AUD`: optional, to protect `/admin` with Cloudflare
     Access instead of the admin token.
4. Open `/admin`, create a token, and put the server address and the token into the client.
5. Optional: run the fetcher on a home connection with a `fetcher` token
   ([fetcher/README.md](fetcher/README.md)).
6. Optional, for "Connect YouTube" on `/connect`: create a Google OAuth client (web
   application, scope `youtube.readonly`, redirect URI
   `https://<your host>/connect/google/callback`) and set `GOOGLE_CLIENT_ID`,
   `GOOGLE_CLIENT_SECRET` and `GOOGLE_TOKEN_KEY` (32 random bytes, base64). Without them the
   page offers pasting only. Set `PRECOMPUTE` to `false` to turn the whole feature off.

Models and limits are plain variables in `wrangler.jsonc`. Without an Anthropic key the
server runs on Workers AI alone, so a fresh deployment needs no model key at all.
`DAILY_GEN_BUDGET` is the spending cap: the most titles written per day across everyone
(3,000 by default, roughly a tenth of a cent each). `DAILY_HAIKU_USD_CAP` is the dollar
cap beside it: the most estimated US dollars of Anthropic (Haiku) calls per UTC day, 3 by
default. The estimate is the recorded tokens of every Anthropic call, including calls whose
title was then rejected and the second step, at the list prices in `src/llm/prices.ts`;
Workers AI calls do not count. Once the day's estimate reaches the cap nothing new is
generated (the same "paused until the day ends" answer as a used-up budget, on every path
including the tick and Generate now), and a run already in flight may finish, so a day can
end a little over. A missing, unparsable or non-positive value means 3. `PRECOMPUTE_PER_DAY`
caps how many new uploads are queued ahead of time. Until `ADMIN_TOKEN` or the Access pair is set,
`/admin` answers 404.

### The admin page

`/admin` is the operator's console:

- Overview: titles stored, reasons for "no title", the waiting list, the breaker, today
  against the daily budget and the Haiku dollar cap, and runs, tokens and timings by day and by model.
- Videos: every video a title was asked for, with search and filters. A video's page shows
  each run: the caption text the model was given, the title it wrote, which model, how many
  attempts and tokens, and how long each stage took. The Cost column is an estimate: the
  tokens of every model call times that model's list price in `src/llm/prices.ts`. Cached
  input and free allowances are not taken off, so the real bill is a little lower.
- Generate now: paste a video id or a link to ask for that video again. It sets the stored
  answer and its retry wait aside and nothing else: a video with a community title, an
  unlisted video or a blocked server gets the same answer as always. When the server cannot
  read YouTube the video goes to the front of the waiting list for a fetcher.
- Close now, in the breaker card while the breaker is open: ends the wait after a bot
  check so the server tries YouTube again with the next video. The count of blocks in a
  row stays, so if that read is blocked too the next wait is twice as long.
- Tokens: create, change the role of, and revoke invite tokens.

To put it behind Cloudflare Access, create a self-hosted Access application for
`<your host>/admin` and `<your host>/admin/*` only. The rest of the host is called by
phones, the fetcher and YouTube's hub and has to stay outside it. Then set
`ACCESS_TEAM_DOMAIN` (`<team>.cloudflareaccess.com`) and `ACCESS_AUD` (the application's
audience tag) and remove `ADMIN_TOKEN`. The Worker checks the Access token on every admin
request itself. A script that calls `/admin/api` uses an Access service token.

### Being a good neighbour

The server makes one request to DeArrow and two to YouTube per generated title, and none
for a lookup. It paces itself (`YT_FETCH_PER_MIN`), stops for a while when YouTube pushes
back, and remembers negative answers. No part of it works around a bot check: not the
server, not the fetcher, not a supplying client. The fetcher can be told to read over both
the IPv4 and the IPv6 address of its own connection (`IP_FAMILIES=both`, off by default);
each address keeps the same pace, and a bot check on either one still stops all of it.
Please keep those limits if you run an instance, and read the
[DeArrow API terms](https://wiki.sponsor.ajay.app/w/API_Docs/DeArrow) before you open one to
many people.

## Development

```
npm ci
npm run check    # types, lint, format, ASCII, tests with coverage
npm run dev      # local Worker
```

Node 26. Tests are vitest: plain Node for the pure modules, real `workerd` for the Worker
and its Durable Object. No test touches the network.

`scripts/eval.mjs` compares models against videos that do have a trusted community title;
`scripts/collect-gold.mjs` collects such videos.

## License

MIT. See [LICENSE](LICENSE).
