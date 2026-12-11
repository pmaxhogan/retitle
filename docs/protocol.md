# Client protocol (v1)

A client asks retitle for a title only after it has checked DeArrow itself and found
no community title. retitle never returns DeArrow data and never submits anything to
DeArrow.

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

Body: `{ "videoId": "<11 characters>" }`. This is the only request that carries a
video id. The server replies when the title is ready, usually within a few seconds.

| Status | Body                                                     | Meaning                                                                                    |
| ------ | -------------------------------------------------------- | ------------------------------------------------------------------------------------------ |
| 200    | `{ "status": "ok", "title": "..." }`                     | Show it.                                                                                   |
| 200    | `{ "status": "none", "reason": "...", "retryAfter": t }` | No title; do not ask again before `t`.                                                     |
| 202    | `{ "status": "pending", "retryAfter": t }`               | Still working, or the server is pacing itself. Look the video up again (step 1) after `t`. |
| 400    | `{ "error": "bad_video_id" }`                            | Not a video id.                                                                            |
| 401    | `{ "error": "unauthorized" }`                            | Missing, wrong or revoked token.                                                           |
| 429    | `{ "error": "rate_limited" }` + `Retry-After`            | Slow down.                                                                                 |
| 503    | `{ "error": "paused" }` + `Retry-After`                  | Generation is paused upstream. Lookups still work.                                         |

`reason` is one of `community`, `ineligible`, `no_transcript`, `declined`, `failed`.

## Client rules

- Keep at most 2 generate requests in flight and queue the rest; drop the oldest
  when the queue is long. One feed scroll must not turn into dozens of parallel
  requests.
- On `401`, stop until the settings change. On `429`, `503`, a timeout or a network
  error, stop all requests for the `Retry-After` time (5 minutes when absent).
- A failure must never change what the user sees: the original (or cleaned-up)
  title stays.
- Never send a generated title to DeArrow as a submission or a vote.

## Health: `GET /healthz`

`{ "ok": true, "version": "<deployment id>", "promptVersion": 1 }`. No token.
