// Previews titles for gold videos against a running retitle server and writes a
// Markdown comparison (summary per model, then one section per video) plus the
// raw responses as <out>.json.
//
// Usage:
//   RETITLE_URL=https://host ADMIN_TOKEN=... node scripts/eval.mjs \
//     [--gold file] [--models "id1,id2"] [--limit 30] [--out file.md]
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";

const DEFAULT_GOLD = ".claude/research/eval/gold.json";
const DEFAULT_OUT = ".claude/research/eval/results.md";
const REQUEST_TIMEOUT_MS = 60000;
const GAP_MS = 1000;
const DEFAULT_RETRY_AFTER_S = 30;

class FatalError extends Error {}

function parseArgs(argv) {
  const args = { gold: DEFAULT_GOLD, models: [], limit: 30, out: DEFAULT_OUT };
  for (let i = 0; i < argv.length; i++) {
    const flag = argv[i];
    const value = () => {
      const next = argv[++i];
      if (next === undefined) throw new Error(`${flag} needs a value`);
      return next;
    };
    if (flag === "--gold") args.gold = value();
    else if (flag === "--models")
      args.models = value()
        .split(",")
        .map((m) => m.trim())
        .filter(Boolean);
    else if (flag === "--limit") {
      args.limit = Number.parseInt(value(), 10);
      if (!Number.isInteger(args.limit) || args.limit < 1)
        throw new Error("--limit needs a positive integer");
    } else if (flag === "--out") args.out = value();
    else throw new Error(`unknown argument: ${flag}`);
  }
  return args;
}

const sleep = (ms) => new Promise((done) => setTimeout(done, ms));

function retryAfterSeconds(response) {
  const header = response.headers.get("retry-after");
  const seconds = header === null ? Number.NaN : Number.parseInt(header, 10);
  return Number.isFinite(seconds) && seconds >= 0 ? seconds : DEFAULT_RETRY_AFTER_S;
}

// One POST to the preview endpoint. Returns {ok, status, body} or {ok:false, error}.
async function previewOnce(baseUrl, token, videoId, models) {
  const body = { videoId, skipCommunityCheck: true };
  if (models.length > 0) body.models = models;
  let response;
  try {
    response = await fetch(`${baseUrl}/admin/api/preview`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${token}`,
        "content-type": "application/json",
      },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
  } catch (error) {
    return { ok: false, error: `request failed: ${error.message}` };
  }
  if (response.status === 401) {
    throw new FatalError("HTTP 401 from /admin/api/preview: ADMIN_TOKEN was rejected. Stopping.");
  }
  if (response.status === 429 || response.status === 503) {
    return {
      ok: false,
      retryable: true,
      status: response.status,
      waitS: retryAfterSeconds(response),
    };
  }
  let parsed;
  try {
    parsed = await response.json();
  } catch {
    return { ok: false, error: `HTTP ${response.status} with a non-JSON body` };
  }
  if (response.status !== 200) {
    const detail = parsed && parsed.error ? `: ${parsed.error}` : "";
    return { ok: false, error: `HTTP ${response.status}${detail}` };
  }
  return { ok: true, status: 200, body: parsed };
}

// Preview one video, retrying once on 429/503 after the retry-after wait.
async function previewVideo(baseUrl, token, videoId, models) {
  let attempt = await previewOnce(baseUrl, token, videoId, models);
  if (!attempt.ok && attempt.retryable) {
    console.log(`  HTTP ${attempt.status}, waiting ${attempt.waitS} s before one retry`);
    await sleep(attempt.waitS * 1000);
    attempt = await previewOnce(baseUrl, token, videoId, models);
    if (!attempt.ok && attempt.retryable) {
      return { ok: false, error: `HTTP ${attempt.status} after retry` };
    }
  }
  return attempt;
}

function median(sorted) {
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
}

function percentile90(sorted) {
  return sorted[Math.min(sorted.length - 1, Math.ceil(0.9 * sorted.length) - 1)];
}

function formatDuration(seconds) {
  if (typeof seconds !== "number") return "unknown";
  const m = Math.floor(seconds / 60);
  const s = String(Math.round(seconds % 60)).padStart(2, "0");
  return `${m}:${s}`;
}

function modelLabel(result) {
  return `${result.provider ?? "?"} / ${result.model ?? "?"}`;
}

function buildSummary(videos) {
  const byModel = new Map();
  for (const video of videos) {
    for (const result of video.response?.results ?? []) {
      const label = modelLabel(result);
      if (!byModel.has(label))
        byModel.set(label, { ok: 0, declined: 0, error: 0, ms: [], titleLengths: [] });
      const stats = byModel.get(label);
      if (typeof result.ms === "number") stats.ms.push(result.ms);
      const kind = result.outcome?.kind;
      if (kind === "ok") {
        stats.ok++;
        stats.titleLengths.push(result.outcome.title.length);
      } else if (kind === "declined") stats.declined++;
      else stats.error++;
    }
  }
  const lines = [
    "## Summary",
    "",
    "| Model | ok | declined | error | median ms | p90 ms | mean title length |",
    "| --- | ---: | ---: | ---: | ---: | ---: | ---: |",
  ];
  if (byModel.size === 0) lines.push("| (no results) | | | | | | |");
  for (const [label, stats] of byModel) {
    const ms = [...stats.ms].sort((a, b) => a - b);
    const med = ms.length ? Math.round(median(ms)) : "-";
    const p90 = ms.length ? Math.round(percentile90(ms)) : "-";
    const mean = stats.titleLengths.length
      ? (stats.titleLengths.reduce((a, b) => a + b, 0) / stats.titleLengths.length).toFixed(1)
      : "-";
    lines.push(
      `| ${label} | ${stats.ok} | ${stats.declined} | ${stats.error} | ${med} | ${p90} | ${mean} |`,
    );
  }
  return lines.join("\n");
}

function describeOutcome(outcome) {
  if (!outcome) return "no outcome";
  if (outcome.kind === "ok") return `"${outcome.title}" (attempts: ${outcome.attempts ?? "?"})`;
  if (outcome.kind === "declined") return `declined: ${outcome.reason}`;
  return `error: ${outcome.message}`;
}

function buildVideoSection(video) {
  const gold = video.gold;
  const lines = [
    `## ${gold.videoId}`,
    "",
    `- Channel: ${video.response?.video?.author ?? "unknown"}`,
    `- Duration: ${formatDuration(video.response?.video?.lengthSeconds)}`,
    `- Original title: "${video.response?.video?.title ?? "unknown"}"`,
    `- Community (gold) title: "${gold.title}"`,
  ];
  if (video.error) {
    lines.push(`- Request error: ${video.error}`);
    return lines.join("\n");
  }
  if (video.response.stopped) {
    lines.push(
      `- Stopped: ${video.response.stopped.reason}${video.response.stopped.detail ? ` - ${video.response.stopped.detail}` : ""}`,
    );
    return lines.join("\n");
  }
  if (video.response.transcript) {
    const t = video.response.transcript;
    lines.push(
      `- Transcript: ${t.chars} chars, ${t.speechChars} speech chars, sampled ${t.sampled}, track ${t.track}, language ${t.language}`,
    );
  }
  for (const result of video.response.results ?? []) {
    lines.push(`- ${modelLabel(result)} (${result.ms} ms): ${describeOutcome(result.outcome)}`);
  }
  return lines.join("\n");
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const baseUrl = (process.env.RETITLE_URL ?? "").replace(/\/+$/, "");
  const token = process.env.ADMIN_TOKEN ?? "";
  if (!baseUrl) throw new Error("RETITLE_URL is not set");
  if (!token) throw new Error("ADMIN_TOKEN is not set");

  const gold = JSON.parse(readFileSync(resolve(args.gold), "utf8"));
  if (!Array.isArray(gold)) throw new Error(`${args.gold} is not a JSON array`);
  const selected = gold.slice(0, args.limit);
  const videos = [];
  const outPath = resolve(args.out);
  let fatal = null;

  try {
    for (let i = 0; i < selected.length; i++) {
      if (i > 0) await sleep(GAP_MS);
      const item = selected[i];
      console.log(`[${i + 1}/${selected.length}] ${item.videoId}`);
      const attempt = await previewVideo(baseUrl, token, item.videoId, args.models);
      if (attempt.ok) {
        videos.push({ gold: item, response: attempt.body });
      } else {
        console.log(`  error: ${attempt.error}`);
        videos.push({ gold: item, error: attempt.error });
      }
    }
  } catch (error) {
    if (!(error instanceof FatalError)) throw error;
    fatal = error.message;
    console.error(fatal);
  }

  const succeeded = videos.filter((v) => v.response).length;
  const header = [
    "# Title preview comparison",
    "",
    `- Server: ${baseUrl}`,
    `- Models: ${args.models.length ? args.models.join(", ") : "(server default)"}`,
    `- Videos requested: ${selected.length}, responses: ${succeeded}, errors: ${videos.length - succeeded}`,
    ...(fatal ? [`- Run stopped early: ${fatal}`] : []),
    "",
  ];
  const markdown = [
    ...header,
    buildSummary(videos),
    "",
    ...videos.map(buildVideoSection).flatMap((section) => [section, ""]),
  ].join("\n");

  mkdirSync(dirname(outPath), { recursive: true });
  writeFileSync(outPath, `${markdown}\n`);
  writeFileSync(`${outPath}.json`, `${JSON.stringify(videos, null, 2)}\n`);
  console.log(
    `wrote ${outPath} and ${outPath}.json (${succeeded} of ${videos.length} videos produced a result)`,
  );

  if (fatal) process.exit(1);
  process.exit(succeeded > 0 ? 0 : 1);
}

main().catch((error) => {
  console.error(error.message);
  process.exit(1);
});
