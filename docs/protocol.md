# Client protocol (v1)

A client asks retitle for a title only after it has checked DeArrow itself and found
no community title. retitle never returns DeArrow data and never submits anything to
DeArrow.

One kind of client cannot make that check: DeArrow's API terms cover every client except
browser extensions. A browser extension therefore asks retitle without it and relies on
two things: the server makes the same check before it writes a title and answers `none`
with reason `community`, and the DeArrow extension, when the user has it, shows the
community title itself.

All responses are JSON. Times are Unix seconds.

## Authentication

`Authorization: Bearer <token>` on every request. A server running in public mode
(`PUBLIC_MODE=true`) accepts requests without it. A bad or revoked token is `401`.

## 1. Look up: `GET /v1/titles/{prefix}`

`prefix` is the first 4 lowercase hex characters of `SHA-256(videoId)` (the video id
as UTF-8). The server answers with every entry it holds under that prefix, so it
does not learn which video the client is showing.

```json
{
  "v": 1,
  "entries": {
    "5f3a...32 hex chars": { "title": "How a neural network recognises handwritten digits" },
    "9c01...32 hex chars": { "none": true, "retryAfter": 1765432100 }
  }
}
```

- An entry's key is the first 32 hex characters of `SHA-256(videoId)`. The client
  computes the key for its own video and ignores the rest.
- `{ "title": ... }`: show it. The text is display-ready (no formatting markers).
- `{ "none": true, "retryAfter": t }`: there is no generated title (a community
  title exists, the video is not eligible, it has no transcript yet, ...). Do not
  call step 2 for this video before `t`.
- No entry: go to step 2.

## 2. Generate: `POST /v1/titles`

Body: `{ "videoId": "<11 characters>" }`. Generate and supply (step 3) are the only
requests that carry a video id. The server replies when the title is ready, usually within a few seconds.

| Status | Body                                                     | Meaning                                                                                                                        |
| ------ | -------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------ |
| 200    | `{ "status": "ok", "title": "..." }`                     | Show it.                                                                                                                       |
| 200    | `{ "status": "none", "reason": "...", "retryAfter": t }` | No title; do not ask again before `t`.                                                                                         |
| 202    | `{ "status": "pending", "retryAfter": t }`               | Still working, or the server is pacing itself. Look the video up again (step 1) after `t`.                                     |
| 200    | `{ "status": "need", "retryAfter": t }`                  | The server cannot read this video from YouTube right now. Supply it (step 3) if you can; otherwise look it up again after `t`. |
| 403    | `{ "error": "supply_not_allowed" }`                      | This token (or a public-mode caller) may not supply transcripts.                                                               |
| 413    | `{ "error": "too_large" }`                               | The body is over 2 MB.                                                                                                         |
| 400    | `{ "error": "bad_video_id" }` or `"bad_supply"`          | Not a video id, or a malformed `supply` object.                                                                                |
| 401    | `{ "error": "unauthorized" }`                            | Missing, wrong or revoked token.                                                                                               |
| 429    | `{ "error": "rate_limited" }` + `Retry-After`            | Slow down.                                                                                                                     |
| 503    | `{ "error": "paused" }` + `Retry-After`                  | Generation is paused upstream. Lookups still work.                                                                             |

`reason` is one of `community`, `ineligible`, `no_transcript`, `declined`, `failed`.

## 3. Supply: `POST /v1/titles` with a `supply` object

YouTube often refuses requests that come from a data centre. When that happens the server
answers `need`, and a client that can read the video itself (the YouTube app on a phone, or
a fetcher on a home connection) may send what the server would have fetched. The server
still does everything else: the DeArrow check, the eligibility rules, the model, validation.

```json
{
  "videoId": "aircAruvnKk",
  "supply": {
    "video": {
      "title": "But what is a neural network?",
      "author": "3Blue1Brown",
      "channelId": "UCYO_jab_esuFRV4b17AJtAw",
      "lengthSeconds": 1118,
      "viewCount": 20000000,
      "keywords": ["neural network"],
      "shortDescription": "first 500 characters at most",
      "isLive": false,
      "isLiveContent": false,
      "isUpcoming": false,
      "isPrivate": false,
      "isCrawlable": true,
      "musicVideoType": null,
      "isShort": false
    },
    "track": { "languageCode": "en", "kind": "asr" },
    "segments": [
      [0, "this is a 3"],
      [1520, "it's sloppily written"]
    ]
  }
}
```

- `video` holds fields of the player response's `videoDetails`, copied as they are.
  `isLive` and `isUpcoming` are `false` when the response does not carry them.
  `isCrawlable` is required and must be copied faithfully: when the response has no such
  field, do not supply the video at all. `viewCount` may be `null`. `musicVideoType` is
  the string the response carries for music uploads, else `null` or left out.
- `isShort` is optional and is not a `videoDetails` field: it says whether the video is a
  Short, which the server never titles. It only matters for a video of 185 seconds or less.
  Work it out from the player response's `streamingData`: take the largest video stream
  that has a `width` and a `height` (in `adaptiveFormats`, and `formats` when present);
  the video is a Short when that stream is square or taller. With no such stream, use
  `streamingData.aspectRatio` (1 or less is a Short). When neither is there, leave
  `isShort` out. The server does not guess: a video of 185 seconds or less without
  `isShort` gets no title.
- A Short needs no captions: send `"isShort": true` with `"track": null, "segments": []`.
- `track` describes the caption track the segments came from: `kind` is `asr` for
  automatic captions, `manual` otherwise. Prefer the video's own language over a
  translation, and a manual track over an automatic one.
- `segments` are `[startMilliseconds, text]` pairs in order. Send at most 12,000; when a
  transcript is longer, keep every k-th segment so the whole video stays covered. The
  server reads about 32,000 characters of it (the start, the end and samples between).
- A video with no caption track: `"track": null, "segments": []`.
- A video the player says is gone or private (status `ERROR`, or a reason that says the
  video is private): send `"supply": { "unavailable": true }` and nothing else.
- Any other refusal says nothing reliable about the video: a bot check ("Sign in to
  confirm you're not a bot"), an outdated client, a rate limit, a regional or age
  restriction. Do not supply; leave the video alone for a few hours.
- Read YouTube signed out. Send no account headers, cookies or tokens with the player
  request or the caption download.

The answer is the same as in step 2. Supplying needs a token with the `supplier` or
`fetcher` role; a public-mode caller without a token cannot supply.

The server uses a supply only for a video it is waiting for (it answered `need` for it, or
listed it in `/v1/wanted`). For any other video the `supply` object is ignored and the
request is handled as a plain generate request. An `unavailable` report from a `supplier`
is kept for an hour only, and the server still asks a fetcher to confirm it. The same goes
for a `supplier`'s video of 185 seconds or less that came without `isShort`: no title for
an hour, and the video stays on the list for a fetcher, which can see its shape.

A `supplier`'s supply with `track: null` is a hint too, because its way of choosing a track
may leave out one the server would use. The answer is `pending` with a `retryAfter` two
minutes away: look the video up again then. Meanwhile the video stays on the list for a
fetcher, and a lookup gets `none` (`no_transcript`) for up to an hour unless the fetcher
found captions and a title was made. A fetcher's `track: null` is final.

When you choose the track, keep the automatic track of the video's original language even
when its address carries `variant=gemini`: on a video with dubbed audio that is the
video's own speech, and the automatic tracks of the dubs are not.

## 4. Fetchers: `GET /v1/wanted?limit=n`

For tokens with the `fetcher` role. Returns videos the server wants a transcript for and
could not read itself: `{ "videos": ["<id>", ...], "retryAfter": t }`, at most `n` (1 to
20, default 5). Each returned video is reserved for this caller for 10 minutes; supply it
(step 3) within that time. When `videos` is empty, ask again after `t`.

## Client rules

- Keep at most 2 generate requests in flight and queue the rest; drop the oldest
  when the queue is long. One feed scroll must not turn into dozens of parallel
  requests.
- On `401`, stop until the settings change. On `429`, `503`, a timeout or a network
  error, stop all requests for the `Retry-After` time (5 minutes when absent).
- A failure must never change what the user sees: the original (or cleaned-up)
  title stays.
- Never send a generated title to DeArrow as a submission or a vote.
- Supply a video only after the server answered `need` for it, or returned it from
  `/v1/wanted`. Read at most one video from YouTube every 3 seconds (a fetcher: one a
  minute by default).
- When YouTube answers with a bot check, stop reading from YouTube for 30 minutes, doubling
  on each repeat up to 6 hours. Do not try to get around it.

## Token roles

| Role       | Look up, generate | Supply | `/v1/wanted` |
| ---------- | ----------------- | ------ | ------------ |
| `reader`   | yes               | no     | no           |
| `supplier` | yes               | yes    | no           |
| `fetcher`  | yes               | yes    | yes          |

A new token is a `reader`; the admin page (or `PATCH /admin/api/tokens/<id>` with
`{"role": ...}`) changes it.

A supplier is trusted to report a video's details and transcript truthfully: give that
role only to people you would let write to the shared cache.

## Health: `GET /healthz`

`{ "ok": true, "version": "<deployment id>", "promptVersion": 1 }`. No token.

## Browsers (CORS)

A browser extension may call the client API from another origin. These paths answer
cross-origin: every `/v1/*` route and `GET /healthz`. Nothing else does: `/admin`, the
WebSub callback and the `/connect` pages send no CORS headers and answer no preflight.

- A preflight (`OPTIONS` on one of those paths) needs no token: it answers `204` with
  `Access-Control-Allow-Origin: *`, `Access-Control-Allow-Methods: GET, POST, OPTIONS`,
  `Access-Control-Allow-Headers: Authorization, Content-Type` and
  `Access-Control-Max-Age: 86400`. It is not counted against any limit and does not touch
  the server's storage.
- Every other answer on those paths, errors included, carries `Access-Control-Allow-Origin: *`
  and `Access-Control-Expose-Headers: Retry-After`, so a script can read the `Retry-After`
  the client rules above depend on.
- The origin is `*` because a request is authorised by the bearer token in its header, never
  by a cookie; `Access-Control-Allow-Credentials` is never sent.
