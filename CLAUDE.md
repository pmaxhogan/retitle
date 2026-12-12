<!-- stack-template: claude-md/project-stub@2 94bd64717081 -->

# retitle

A Cloudflare Worker that writes titles for YouTube videos that have no DeArrow community
title, from the video's transcript. README.md is the user-facing description;
docs/protocol.md is the client contract.

## Commands

- `npm run check` - everything CI runs: types, lint, format, ASCII, tests with coverage
- `npm test` - tests only (`--project unit` for plain Node, `--project integration` for workerd)
- `npm run dev` - local Worker (`wrangler dev`)
- `npm run build` - what Workers Builds runs: the whole check, then a dry-run bundle
- `node scripts/eval.mjs` - compare models against videos that have a trusted community title

Deploys happen on push to main through Workers Builds. Never run `wrangler deploy` by hand.

## Layout

- `src/index.ts` - Worker entry: routing, the scheduled handler, the `Store` export
- `src/types.ts` - the contract between the modules below; change it deliberately
- `src/youtube/` - player request, eligibility, caption track choice, transcript text
- `src/llm/` - prompt, providers (Workers AI, Anthropic), validation of model output
- `src/pipeline.ts` - one video in, one outcome out: DeArrow check, eligibility, transcript, model
- `src/dearrow.ts` - "does a community title exist" by hash prefix
- `src/store/` - the SQLite Durable Object: titles, tokens, limits, breaker, the wanted queue,
  channels, sealed Google tokens, the run history. `schema.ts` holds numbered migrations:
  add a step, never edit one that has shipped
- `src/api/` - HTTP handlers: `/v1` (look up, generate, supply, wanted), `/admin`, access
  checks, `tick.ts` (the every-minute cron), `precompute.ts` (store and env adapter)
- `src/precompute/` - WebSub, feeds, channel import, Google sign-in, the `/connect` pages.
  Pure handlers over an interface; the Store implements it
- `fetcher/` - a small container for a home connection: leases wanted videos, reads YouTube
  signed out and supplies the transcript. Shares `src/youtube/` with the Worker
- `test/unit/` - Node tests for pure modules; `test/integration/` - Worker and Store in workerd
- `test/fixtures/` - trimmed real responses; no test touches the network

## Rules that are easy to break

- Never generate a title unless DeArrow positively answered "no community title".
- Never submit anything to DeArrow, and never store or return DeArrow's title text.
- A video id must never appear in a log line, or in a row next to a token or an address.
- Unlisted, private, live and upcoming videos are refused; a bot check from YouTube opens
  the breaker and is never cached as a per-video result.
- Shorts never get a title. A video of 185 seconds or less is a Short when its largest
  stream is square or taller; when the shape is unknown it is refused too (`shape_unknown`),
  never guessed. A phone's short video without `isShort` is kept for an hour only and
  stays queued, so the fetcher, which reads the shape, settles it.
- A phone's word that a video has no caption track is a hint, like its word that a video
  is gone: the answer is `pending`, the row is kept for an hour and the video stays queued
  for a fetcher. Only a fetcher's or the server's own "no track" is final.
- `src/llm/prices.ts` holds list prices for the admin page's estimate and for the daily
  Anthropic cap (`DAILY_HAIKU_USD_CAP`, read from the same recorded runs the admin usage
  view reads). Look a price up on the provider's page and update `PRICES_AS_OF` with it;
  never fill one in from memory.
- The daily Anthropic cap holds on every path that starts a model call (generate, supply,
  the tick, admin "Generate now"): a new such path must call `dayIsSpent` in the store.
  Only Anthropic calls count; a used-up cap pauses, it never falls through to Workers AI.
- Bump `PROMPT_VERSION` in `src/llm/index.ts` when the prompt or the validator changes.
- A bot check is never worked around: no cookies, tokens or visitor data, and no moving to
  another address to get past one. The server answers `need` and a trusted client supplies
  the transcript instead.
- The fetcher's `IP_FAMILIES=both` reads over IPv4 and IPv6 in turn, at the same pace per
  family. Keep it that way round: a bot check on either family stops both, and reading
  resumes on the family that was checked. `undici` (its connection pools) is the fetcher's
  one runtime dependency and the only entry in `dependencies`; the Worker must not import it.
- Supplied details are trusted only from a supplier or fetcher token, must carry
  `isCrawlable`, and are used only for a video the server is waiting for.
- Nothing may link a channel or a video to a person: no user id on a channel row, coarse
  timestamps, and the Google token row holds only the sealed token.
- A run row (the `runs` table behind the admin page) keeps a video's title, channel and
  caption text only once the eligibility check has passed, and never a token, a role or an
  address. A bot check is not a run and is never recorded.
- The admin "Generate now" sets the stored answer and its backoff aside and nothing else.
  It must never skip the community check, the eligibility check, the breaker or the budget.
- Only the operator's "Close now" may end the breaker's wait early, and it keeps the
  streak: the server probes with one video and a block straight after doubles the wait.
  No code path may clear the streak except a read that succeeded.
- Every HTML page is sent with `Cache-Control: no-store, no-transform`. Without
  `no-transform` Cloudflare adds its analytics script to the page (it copies the page's
  nonce, so the content policy does not stop it) and that script reports the address of
  the page being read.
- CORS belongs to the client API only (`/v1/*` and `/healthz`) and is decided in one place,
  `createHandler` in `src/index.ts` via `src/api/cors.ts`. Never add it to `/admin`, the
  WebSub callback or `/connect`, never add `Allow-Credentials`, and never put it in a handler.
- `src/youtube/` runs in both the Worker and plain Node (the fetcher). Keep it free of
  Worker-only APIs.

<!-- stack:begin (managed by the stack plugin; edit via /stack:remember or by hand, keep the markers) -->

## Stack

- scope: pmaxhogan
- mode: deploy.target=cloudflare-workers-builds
- mode: deps.dependabot-mechanism=workflow-run
- mode: stack.type=workers
- mode: test.coverage-ratchet=compare-job
- exception: auth.web - Only /admin sits behind Cloudflare Access. /v1, the WebSub callback and /connect use the app's own invite tokens or signatures. Reason: they are called by a phone app and by YouTube's hub, which cannot do an interactive Access login, and public mode must work without one. (2026-12-11)

<!-- stack:end -->
