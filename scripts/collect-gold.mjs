// Collects videos that carry a trusted community title on DeArrow, as reference
// answers for comparing title models. Reads the DeArrow branding API by a random
// 4-hex-character prefix, one request at a time.
//
// Usage: node scripts/collect-gold.mjs [--prefixes N] [--out path]
import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";

const API = "https://sponsor.ajay.app/api/branding";
const USER_AGENT = "retitle-eval (+https://github.com/pmaxhogan/retitle)";
const DEFAULT_OUT = ".claude/research/eval/gold.json";
const TARGET_KEPT = 70;
const GAP_MS = 1500;
const RETRY_WAIT_MS = 10000;
const MAX_CONSECUTIVE_FAILURES = 3;

function parseArgs(argv) {
  const args = { prefixes: 45, out: DEFAULT_OUT };
  for (let i = 0; i < argv.length; i++) {
    const flag = argv[i];
    if (flag === "--prefixes") {
      args.prefixes = Number.parseInt(argv[++i], 10);
      if (!Number.isInteger(args.prefixes) || args.prefixes < 1) {
        throw new Error("--prefixes needs a positive integer");
      }
    } else if (flag === "--out") {
      args.out = argv[++i];
      if (!args.out) throw new Error("--out needs a path");
    } else {
      throw new Error(`unknown argument: ${flag}`);
    }
  }
  return args;
}

const sleep = (ms) => new Promise((done) => setTimeout(done, ms));

function randomPrefix(used) {
  for (;;) {
    const prefix = randomBytes(2).toString("hex");
    if (!used.has(prefix)) {
      used.add(prefix);
      return prefix;
    }
  }
}

// Removes DeArrow ">" formatting markers (a ">" directly before a word, at the
// start or after a space), then collapses whitespace.
function cleanTitle(raw) {
  return raw
    .replace(/(^|\s)>(?=[\p{L}\p{N}])/gu, "$1")
    .replace(/\s+/g, " ")
    .trim();
}

function keptFromBody(body) {
  const kept = [];
  for (const [videoId, value] of Object.entries(body)) {
    const titles = value && Array.isArray(value.titles) ? value.titles : [];
    const first = titles[0];
    if (!first || typeof first.title !== "string") continue;
    if (first.original !== false) continue;
    const trusted = first.locked === true || (typeof first.votes === "number" && first.votes >= 1);
    if (!trusted) continue;
    kept.push({
      videoId,
      title: cleanTitle(first.title),
      votes: first.votes,
      locked: first.locked === true,
    });
  }
  return kept;
}

async function fetchPrefix(prefix) {
  const response = await fetch(`${API}/${prefix}`, {
    headers: { "user-agent": USER_AGENT, accept: "application/json" },
    signal: AbortSignal.timeout(20000),
  });
  if (response.status !== 200) {
    throw new Error(`HTTP ${response.status}`);
  }
  return response.json();
}

function loadExisting(outPath) {
  if (!existsSync(outPath)) return new Map();
  const existing = JSON.parse(readFileSync(outPath, "utf8"));
  if (!Array.isArray(existing)) throw new Error(`${outPath} is not a JSON array`);
  return new Map(existing.map((entry) => [entry.videoId, entry]));
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const outPath = resolve(args.out);
  const kept = loadExisting(outPath);
  const startCount = kept.size;
  const used = new Set();
  let requested = 0;
  let consecutiveFailures = 0;

  while (requested < args.prefixes && kept.size < TARGET_KEPT) {
    if (requested > 0) await sleep(GAP_MS);
    const prefix = randomPrefix(used);
    requested++;
    try {
      const body = await fetchPrefix(prefix);
      consecutiveFailures = 0;
      for (const entry of keptFromBody(body)) {
        if (!kept.has(entry.videoId) && kept.size < TARGET_KEPT) kept.set(entry.videoId, entry);
      }
      console.log(`prefix ${prefix}: ok, kept so far ${kept.size}`);
    } catch (error) {
      consecutiveFailures++;
      console.log(`prefix ${prefix}: ${error.message}, waiting 10 s and skipping`);
      if (consecutiveFailures >= MAX_CONSECUTIVE_FAILURES) {
        console.log(`${MAX_CONSECUTIVE_FAILURES} failures in a row, stopping`);
        break;
      }
      await sleep(RETRY_WAIT_MS);
    }
  }

  const entries = [...kept.values()];
  mkdirSync(dirname(outPath), { recursive: true });
  writeFileSync(outPath, `${JSON.stringify(entries, null, 2)}\n`);
  console.log(`prefixes requested: ${requested}`);
  console.log(`videos kept: ${entries.length} (${entries.length - startCount} new this run)`);
  console.log(`wrote ${outPath}`);
}

main().catch((error) => {
  console.error(error.message);
  process.exit(1);
});
