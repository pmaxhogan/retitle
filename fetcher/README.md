# retitle fetcher

A small program that runs on a home connection and helps a retitle server read videos it
cannot. YouTube often refuses requests from data centres, so the server keeps a queue of
videos it could not read; the fetcher takes videos from that queue, reads their details and
captions from YouTube slowly, and sends them back (docs/protocol.md, sections 3 and 4).

You need a token with the `fetcher` role.

## Run with docker compose

```sh
cd fetcher
printf 'RETITLE_URL=https://retitle.example.com\nRETITLE_TOKEN=your-token\n' > .env
docker compose up -d --build
docker compose logs -f
```

## Run the published image

Every change to the fetcher on `main` is published as
`ghcr.io/pmaxhogan/retitle-fetcher:latest` (and `:sha-<commit>`):

```sh
docker run -d --name retitle-fetcher --restart unless-stopped --memory 128m \
  -e RETITLE_URL=https://retitle.example.com -e RETITLE_TOKEN=your-token \
  ghcr.io/pmaxhogan/retitle-fetcher:latest
```

## Build it yourself

Build from the repository root:

```sh
docker build -f fetcher/Dockerfile -t retitle-fetcher .
docker run -d --name retitle-fetcher --restart unless-stopped --memory 128m \
  -e RETITLE_URL=https://retitle.example.com -e RETITLE_TOKEN=your-token retitle-fetcher
```

## Settings

| Variable           | Default  | Meaning                                                            |
| ------------------ | -------- | ------------------------------------------------------------------ |
| `RETITLE_URL`      | required | Origin of the server, `https://` only, no path.                    |
| `RETITLE_TOKEN`    | required | Token with the `fetcher` role.                                     |
| `INTERVAL_SECONDS` | 60       | Pause after each video (minimum 20). One video costs two requests. |
| `BATCH`            | 5        | Videos asked for at a time (1 to 20).                              |
| `IDLE_SECONDS`     | 60       | Shortest wait when the queue is empty.                             |
| `DEBUG`            | unset    | `1` also logs video ids and error details.                         |

A wrong setting stops the program at start with a message saying which one.

## What it logs

One JSON object per line on standard output, each with an `evt` name: `start`, `leased`
(count), `video` (outcome and duration in ms), `idle`, `batch_done`, `bot_check` (streak and
sleep), `unauthorized`, `lease_error`, `server_retry`, `stop`. Video ids are not logged unless
`DEBUG=1`.

## Backing off

When YouTube answers with a bot check ("Sign in to confirm you're not a bot"), the fetcher
sends nothing for that video, drops the rest of the batch, and stops reading from YouTube for
30 minutes, doubling on each repeat up to 6 hours. A successful read resets the wait. It never
tries to get around a bot check: no cookies, tokens, proxies or other addresses. If the server
refuses the token it waits 10 minutes and tries again, so a fixed token is picked up without a
restart. On SIGTERM it finishes the current video and exits.
