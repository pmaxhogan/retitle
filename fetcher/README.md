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
| `IP_FAMILIES`      | `system` | `both` reads over IPv4 and IPv6 in turn (see below).               |
| `DEBUG`            | unset    | `1` also logs video ids and error details.                         |

A wrong setting stops the program at start with a message saying which one.

## Reading over IPv4 and IPv6

A home connection usually has an IPv4 address and an IPv6 one. Left alone, the fetcher uses
whichever the system prefers, which is nearly always the same one. With `IP_FAMILIES=both` it
reads one video over IPv4, the next over IPv6, and so on. `INTERVAL_SECONDS` then counts per
family: each address still sees one video per interval, and the fetcher reads two (at the
minimum of 20, one video every 10 seconds).

- The container needs working IPv6; in Docker that means a network with IPv6 enabled.
- At start the fetcher asks the retitle server's health page once over each family. A family
  that does not answer, or that later fails three reads in a row, rests for 30 minutes and is
  then asked again. With one family resting the pause goes back to a full interval.
- This is not a way around a bot check. A bot check on either family stops all reading for
  the usual wait, and reading starts again on the family that was checked, not on the other
  one in its place.

## What it logs

One JSON object per line on standard output, each with an `evt` name: `start`, `leased`
(count), `video` (outcome and duration in ms, and `family` with `IP_FAMILIES=both`), `idle`,
`batch_done`, `bot_check` (streak and sleep), `families` (the families in use), `family_rest`,
`unauthorized`, `lease_error`, `server_retry`, `stop`. Video ids are not logged unless
`DEBUG=1`, and addresses never are.

## Backing off

When YouTube answers with a bot check ("Sign in to confirm you're not a bot"), the fetcher
sends nothing for that video, drops the rest of the batch, and stops reading from YouTube for
30 minutes, doubling on each repeat up to 6 hours. A successful read resets the wait. It never
tries to get around a bot check: no cookies, tokens or proxies, and no moving to another
address to get past one. If the server refuses the token it waits 10 minutes and tries again,
so a fixed token is picked up without a restart. On SIGTERM it finishes the current video and
exits.
