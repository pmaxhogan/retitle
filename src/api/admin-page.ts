import { PRICES_AS_OF } from "../llm/prices.ts";

/**
 * The admin console: one self-contained page, no external assets.
 *
 * Everything the API returns (titles, channel names, transcripts, model answers) is untrusted
 * text, so the script builds the DOM with createElement and textContent only. Keep it that way:
 * no innerHTML, no inline handlers, no inline style attributes (the CSP forbids them anyway).
 * The script is plain JS inside a template literal, so it must not contain a backtick, a
 * dollar-brace pair or a backslash.
 */
export function adminPage(nonce: string): string {
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>retitle admin</title>
<style nonce="${nonce}">
:root { color-scheme: light dark; --line: #8886; --soft: #8882; --bad: #b00020; --good: #1b6e2d; --warn: #8a5a00; }
@media (prefers-color-scheme: dark) { :root { --bad: #ff8a80; --good: #7bd88f; --warn: #ffcc66; } }
* { box-sizing: border-box; }
[hidden] { display: none !important; }
body { font: 14px/1.4 system-ui, sans-serif; margin: 0; }
h1 { font-size: 1.15rem; margin: 0; }
h2 { font-size: 1.05rem; margin: 1.4rem 0 .4rem; }
h3 { font-size: .95rem; margin: 0; }
h4 { font-size: .8rem; margin: 0 0 .2rem; text-transform: uppercase; opacity: .7; }
a { color: LinkText; }
.top { display: flex; flex-wrap: wrap; align-items: center; gap: .4rem 1rem; padding: .5rem 1rem; border-bottom: 1px solid var(--line); }
.tabs { display: flex; flex-wrap: wrap; gap: .25rem; flex: 1; }
@media (max-width: 40rem) { .tabs { order: 3; flex: 1 1 100%; } #refresh { margin-left: auto; } h1 { flex: 1; } }
.tabs a { padding: .2rem .7rem; border-radius: 4px; text-decoration: none; color: inherit; border: 1px solid transparent; }
.tabs a:hover { border-color: var(--line); }
.tabs a[aria-current="page"] { background: var(--soft); font-weight: 600; border-color: var(--line); }
main { padding: .5rem 1rem 3rem; max-width: 100rem; margin: 0 auto; }
input, select, button, textarea { font: inherit; padding: .25rem .5rem; max-width: 100%; }
button { cursor: pointer; }
button[disabled] { cursor: default; }
code { background: var(--soft); padding: .05rem .3rem; border-radius: 3px; overflow-wrap: anywhere; }
.msg { margin: .5rem 1rem 0; overflow-wrap: anywhere; }
.msg:empty { display: none; }
.err, .bad { color: var(--bad); }
.ok, .good { color: var(--good); }
.warn { color: var(--warn); }
.muted { opacity: .7; }
.banner { margin: .5rem 1rem 0; padding: .5rem .75rem; background: var(--bad); color: Canvas; border-radius: 4px; display: flex; flex-wrap: wrap; gap: .5rem 1rem; align-items: center; font-weight: 600; }
.row { display: flex; flex-wrap: wrap; gap: .4rem; align-items: center; margin: .3rem 0; }
.row .grow { flex: 1 1 14rem; min-width: 0; }
.scroll { overflow-x: auto; max-width: 100%; }
table { border-collapse: collapse; width: 100%; font-size: 13px; }
th, td { border-bottom: 1px solid var(--line); padding: .25rem .5rem; text-align: left; vertical-align: top; }
th { white-space: nowrap; background: var(--soft); }
td.num, th.num { text-align: right; font-variant-numeric: tabular-nums; white-space: nowrap; }
td.nowrap { white-space: nowrap; }
tr.click { cursor: pointer; }
tbody tr:hover { background: var(--soft); }
.cut { display: inline-block; max-width: 18rem; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; vertical-align: bottom; }
.cut.s { max-width: 9rem; }
.cut.l { max-width: 30rem; }
table.fixed { table-layout: fixed; min-width: 76rem; }
table.fixed td { padding: .25rem .4rem; overflow: hidden; }
table.fixed th { padding: .25rem .4rem; }
table.fixed .cut { display: block; max-width: none; }
.c-when { width: 8.5rem; } .c-video { width: 10.5rem; } .c-orig { width: 11rem; } .c-result { width: 15rem; } .c-chan { width: 7rem; }
.c-src { width: 4.5rem; } .c-model { width: 7rem; } .c-tok { width: 6rem; } .c-cost { width: 5rem; } .c-time { width: 6.5rem; }
.cards { display: grid; grid-template-columns: repeat(auto-fit, minmax(16rem, 1fr)); gap: .75rem; align-items: start; }
@media (min-width: 44rem) { .card.wide { grid-column: span 2; } }
.card { border: 1px solid var(--line); border-radius: 4px; padding: .5rem .75rem; min-width: 0; }
dl.kv { display: grid; grid-template-columns: auto 1fr; gap: .1rem .75rem; margin: 0; }
dl.kv dt { opacity: .7; }
dl.kv dd { margin: 0; overflow-wrap: break-word; min-width: 0; font-variant-numeric: tabular-nums; }
.badge { display: inline-block; padding: 0 .4rem; border: 1px solid var(--line); border-radius: 3px; font-size: 12px; }
.facts { display: grid; grid-template-columns: repeat(auto-fit, minmax(14rem, 1fr)); gap: .6rem; margin: .5rem 0; }
.run { border: 1px solid var(--line); border-radius: 4px; padding: .5rem .75rem; margin: .75rem 0; }
.run-head { display: flex; flex-wrap: wrap; gap: .3rem .6rem; align-items: baseline; }
.answer { font-size: 1.05rem; font-weight: 600; margin: .3rem 0; overflow-wrap: anywhere; }
.notice { border: 1px solid var(--line); border-left-width: 4px; border-radius: 4px; padding: .4rem .75rem; margin: .6rem 0; overflow-wrap: anywhere; }
.notice.ok { border-left-color: var(--good); color: inherit; }
.notice.warn { border-left-color: var(--warn); color: inherit; }
.notice.err { border-left-color: var(--bad); color: inherit; }
pre.transcript { max-height: 24rem; overflow: auto; white-space: pre-wrap; overflow-wrap: anywhere; font: 12px/1.45 ui-monospace, Menlo, Consolas, monospace; border: 1px solid var(--line); padding: .5rem; margin: .25rem 0; }
pre.raw { max-height: 30rem; overflow: auto; font: 12px/1.4 ui-monospace, Menlo, Consolas, monospace; border: 1px solid var(--line); padding: .5rem; }
details > summary { cursor: pointer; margin: .5rem 0; }
.confirm { display: inline-flex; flex-wrap: wrap; gap: .4rem; align-items: center; padding: .2rem .5rem; border: 1px solid var(--bad); border-radius: 4px; }
</style>
</head>
<body>
<div class="top">
  <h1>retitle admin</h1>
  <nav class="tabs" id="tabs" aria-label="Sections">
    <a href="#overview" data-tab="overview">Overview</a>
    <a href="#videos" data-tab="videos">Videos</a>
    <a href="#queue" data-tab="queue">Queue</a>
    <a href="#tokens" data-tab="tokens">Tokens</a>
  </nav>
  <button id="refresh" type="button">Refresh</button>
</div>
<div id="expired" class="banner" role="alert" hidden>
  <span>Session expired. Reload the page to sign in again.</span>
  <button id="reload" type="button">Reload</button>
</div>
<form id="auth" class="msg" hidden autocomplete="off"></form>
<p id="msg" class="msg" role="status"></p>
<main data-prices="${PRICES_AS_OF}">
  <section id="view-overview" hidden></section>
  <section id="view-videos" hidden></section>
  <section id="view-video" hidden></section>
  <section id="view-queue" hidden></section>
  <section id="view-tokens" hidden></section>
</main>

<script nonce="${nonce}">
"use strict";
const $ = (id) => document.getElementById(id);
const stored = () => sessionStorage.getItem("retitle-admin") || "";
const TABS = ["overview", "videos", "queue", "tokens"];
const REASONS = ["community", "ineligible", "no_transcript", "declined", "failed"];
const POLL_MS = 5000;
const POLL_MAX_MS = 180000;

/* ---------- formatting ---------- */

const pad2 = (n) => (n < 10 ? "0" : "") + n;
const isNum = (v) => typeof v === "number" && isFinite(v);
const dash = (v) => (v === null || v === undefined || v === "" ? "-" : String(v));
const num = (n) => (isNum(n) ? n.toLocaleString("en-US") : "-");
const plural = (n, one, many) => num(n) + " " + (n === 1 ? one : many);

function ms(n) {
  if (!isNum(n)) return "-";
  return n >= 1000 ? (n / 1000).toFixed(1) + " s" : Math.round(n) + " ms";
}
function pair(a, b) {
  return isNum(a) || isNum(b) ? num(a) + " / " + num(b) : "-";
}
/* A cost estimate in US dollars: a run costs a fraction of a cent, so small sums keep more digits. */
function usd(n) {
  if (!isNum(n)) return "-";
  return "$" + (n >= 1 ? n.toFixed(2) : n >= 0.01 ? n.toFixed(3) : n.toFixed(5));
}
const COST_NOTE = "Estimate at list prices as of " + document.querySelector("main").dataset.prices + ": tokens of every model call times that model's price. Cached input and free allowances are not taken off.";
function fmtTime(sec) {
  if (!isNum(sec)) return "-";
  const d = new Date(sec * 1000);
  return d.getFullYear() + "-" + pad2(d.getMonth() + 1) + "-" + pad2(d.getDate()) + " " +
    pad2(d.getHours()) + ":" + pad2(d.getMinutes()) + ":" + pad2(d.getSeconds());
}
function isoTime(sec) {
  return isNum(sec) ? new Date(sec * 1000).toISOString() : "";
}
function utcDay(sec) {
  return isNum(sec) ? new Date(sec * 1000).toISOString().slice(0, 10) : "-";
}
function rel(sec) {
  if (!isNum(sec)) return "";
  const diff = Math.round(sec - Date.now() / 1000);
  const abs = Math.abs(diff);
  let text;
  if (abs < 45) return "now";
  if (abs < 3600) text = Math.round(abs / 60) + " min";
  else if (abs < 86400) text = Math.round(abs / 3600) + " h";
  else text = Math.round(abs / 86400) + " d";
  return diff > 0 ? "in " + text : text + " ago";
}
function timeAndRel(sec) {
  return isNum(sec) ? fmtTime(sec) + " (" + rel(sec) + ")" : "-";
}
/* Queue times: 0 means "never set", and a time already past needs no date. */
function isAhead(sec) {
  return isNum(sec) && sec > Date.now() / 1000;
}
function dueText(sec) {
  return isAhead(sec) ? timeAndRel(sec) : "now";
}
function leaseText(sec) {
  return isAhead(sec) ? timeAndRel(sec) : "not leased";
}
function aheadIso(sec) {
  return isAhead(sec) ? isoTime(sec) : "";
}
function dur(sec) {
  if (!isNum(sec)) return "-";
  const h = Math.floor(sec / 3600);
  const m = Math.floor((sec % 3600) / 60);
  return h + ":" + pad2(m) + ":" + pad2(Math.floor(sec % 60));
}
function resultText(row) {
  if (row.status === "ok") return dash(row.title);
  if (row.status === "none") {
    return "none: " + dash(row.reason) + (row.detail ? " (" + row.detail + ")" : "");
  }
  return "pending";
}

/* ---------- DOM helpers ---------- */

function put(el, c) {
  if (Array.isArray(c)) c.forEach((x) => put(el, x));
  else if (c === null || c === undefined || c === false) return;
  else if (c instanceof Node) el.append(c);
  else el.append(document.createTextNode(String(c)));
}
function h(tag, attrs, ...kids) {
  const el = document.createElement(tag);
  if (attrs) {
    for (const k of Object.keys(attrs)) {
      const v = attrs[k];
      if (v === null || v === undefined || v === false) continue;
      if (k === "class") el.className = v;
      else if (k.slice(0, 2) === "on") el.addEventListener(k.slice(2), v);
      else if (k === "colspan") el.setAttribute("colspan", v);
      else if (k in el) el[k] = v;
      else el.setAttribute(k, v);
    }
  }
  kids.forEach((kid) => put(el, kid));
  return el;
}
function td(v) {
  const o = v !== null && typeof v === "object" && !(v instanceof Node) && !Array.isArray(v) ? v : { c: v };
  const el = document.createElement("td");
  if (o.cls) el.className = o.cls;
  if (o.title) el.title = o.title;
  put(el, o.c);
  return el;
}
function table(heads, rows, opts) {
  const o = opts || {};
  const head = h("tr", null, heads.map((x) => {
    const th = h("th", { class: x.num ? "num" : "" }, x.label || x);
    if (x.title) th.title = x.title;
    return th;
  }));
  const body = h("tbody");
  rows.forEach((r) => body.append(r instanceof Node ? r : h("tr", null, r.map(td))));
  if (!rows.length) {
    body.append(h("tr", null, h("td", { colspan: heads.length, class: "muted" }, o.empty || "Nothing to show.")));
  }
  return h("div", { class: "scroll" }, h("table", null, h("thead", null, head), body));
}
function cut(text, size) {
  const t = dash(text);
  return h("span", { class: "cut " + (size || ""), title: t === "-" ? "" : t }, t);
}
function badge(text, cls) {
  return h("span", { class: "badge " + (cls || "") }, dash(text));
}
function kv(pairs) {
  const dl = h("dl", { class: "kv" });
  pairs.forEach((p) => dl.append(h("dt", null, p[0]), h("dd", { class: p[2] || "", title: p[3] }, p[1])));
  return dl;
}
function card(title, pairs) {
  return h("div", { class: "card" }, h("h4", null, title), kv(pairs));
}
function ytLink(id, label) {
  const a = document.createElement("a");
  a.href = "https://www.youtube.com/watch?v=" + encodeURIComponent(id);
  a.rel = "noreferrer noopener";
  a.target = "_blank";
  a.textContent = label || "YouTube";
  return a;
}
function videoLink(id) {
  const a = document.createElement("a");
  a.href = "#video/" + encodeURIComponent(id);
  a.textContent = id;
  return a;
}

/* ---------- messages and api ---------- */

function show(text, kind) {
  const el = $("msg");
  el.textContent = text || "";
  el.className = "msg " + (kind || "err");
}
function fail(e) {
  if (e && e.expired) return;
  show(e && e.message ? e.message : String(e), "err");
}
function clearLoading(box) {
  if (box.firstChild && !box.querySelector(".cards, table")) box.replaceChildren();
}
function expire() {
  $("expired").hidden = false;
  stopPoll();
  const e = new Error("Session expired. Reload the page to sign in again.");
  e.expired = true;
  return e;
}

/*
 * The token box is built only when the server asks for a token. A password field that is in
 * the page from the start makes a browser's password manager fill a saved user name into the
 * nearest text field, which was the Videos search box: the next Refresh then searched for it.
 */
function askToken() {
  const box = $("auth");
  if (!box.firstChild) {
    const input = h("input", { id: "token", type: "password", autocomplete: "off" });
    box.append(h("label", null, "Admin token ", input), " ", h("button", { id: "save", type: "submit" }, "Use"));
    box.addEventListener("submit", (ev) => {
      ev.preventDefault();
      sessionStorage.setItem("retitle-admin", input.value);
      box.hidden = true;
      route();
    });
  }
  box.hidden = false;
}

async function api(path, method, body) {
  const headers = { "content-type": "application/json" };
  if (stored()) headers.authorization = "Bearer " + stored();
  let res;
  try {
    res = await fetch(path, {
      method: method || "GET",
      headers,
      redirect: "manual",
      body: body === undefined ? undefined : JSON.stringify(body),
    });
  } catch (e) {
    throw expire();
  }
  const type = res.headers.get("content-type") || "";
  if (res.redirected || res.type === "opaqueredirect" || type.indexOf("json") < 0) throw expire();
  let data;
  try {
    data = await res.json();
  } catch (e) {
    throw expire();
  }
  if (res.status === 401) {
    askToken();
    const err = new Error("unauthorized: enter the admin token");
    err.status = 401;
    throw err;
  }
  if (!res.ok) {
    const err = new Error((data && data.error) || "http " + res.status);
    err.status = res.status;
    throw err;
  }
  return data;
}

/* ---------- routing ---------- */

let routeSeq = 0;
let pollTimer = null;
let lastForce = null;
let videosDirty = true;

function safeDecode(s) {
  try {
    return decodeURIComponent(s);
  } catch (e) {
    return s;
  }
}
function parseHash() {
  const raw = location.hash.slice(1);
  const i = raw.indexOf("/");
  const name = i < 0 ? raw : raw.slice(0, i);
  const arg = i < 0 ? "" : safeDecode(raw.slice(i + 1));
  if (name === "video" && arg) return { view: "video", id: arg };
  if (TABS.indexOf(name) >= 0) return { view: name };
  return { view: "overview" };
}
function openVideo(id) {
  const target = "#video/" + encodeURIComponent(id);
  if (location.hash === target) route();
  else location.hash = target;
}

const loaders = {
  overview: loadOverview,
  videos: loadVideosView,
  video: loadDetail,
  queue: loadQueue,
  tokens: loadTokens,
};

function route() {
  const r = parseHash();
  const seq = ++routeSeq;
  stopPoll();
  show("");
  for (const name of ["overview", "videos", "video", "queue", "tokens"]) {
    $("view-" + name).hidden = name !== r.view;
  }
  const activeTab = r.view === "video" ? "videos" : r.view;
  document.querySelectorAll("#tabs a").forEach((a) => {
    if (a.dataset.tab === activeTab) a.setAttribute("aria-current", "page");
    else a.removeAttribute("aria-current");
  });
  loaders[r.view](r, seq, false);
}

/* ---------- overview ---------- */

async function loadOverview(r, seq) {
  const box = $("view-overview");
  if (!box.firstChild) box.append(h("p", { class: "muted" }, "Loading..."));
  try {
    const [stats, usage] = await Promise.all([api("/admin/api/stats"), api("/admin/api/usage?days=14")]);
    if (seq !== routeSeq) return;
    box.replaceChildren(...renderOverview(stats, usage));
  } catch (e) {
    clearLoading(box);
    fail(e);
  }
}

function breakerCard(br) {
  const box = card("YouTube breaker", [
    ["State", br.open ? "open until " + timeAndRel(br.until) : "closed", br.open ? "bad" : "good"],
    ["Failure streak", num(br.consecutive)],
  ]);
  if (!br.open) return box;
  const button = h("button", { type: "button", onclick: async () => {
    button.disabled = true;
    try {
      const out = await api("/admin/api/breaker/close", "POST");
      $("refresh").click();
      show(out.closed
        ? "Breaker closed. The server tries YouTube again with the next video."
        : "The breaker was already closed.", out.closed ? "ok" : "warn");
    } catch (e) {
      button.disabled = false;
      fail(e);
    }
  } }, "Close now");
  box.append(
    h("div", { class: "row" }, button),
    h("p", { class: "muted" }, "Ends the wait early and keeps the streak: if YouTube blocks the next read too, the wait doubles."),
  );
  return box;
}

const GOOGLE_STALE_SEC = 36 * 3600;
function googleRow(pre) {
  let text = num(pre.googleTokens);
  const extra = [];
  let bad = false;
  if (isNum(pre.googleFailing)) {
    extra.push(num(pre.googleFailing) + " failing");
    if (pre.googleFailing > 0) bad = true;
  }
  if (isNum(pre.googleOldestOkAt) && pre.googleOldestOkAt > 0) {
    extra.push("last pulled fine " + rel(pre.googleOldestOkAt));
    if (Date.now() / 1000 - pre.googleOldestOkAt > GOOGLE_STALE_SEC) {
      bad = true;
      extra.push("STALE: over 36 h");
    }
  } else if (pre.googleTokens > 0 && isNum(pre.googleOldestOkAt)) {
    extra.push("never pulled fine");
    bad = true;
  }
  if (extra.length) text += " (" + extra.join(", ") + ")";
  return ["Google accounts connected", text, bad ? "bad" : ""];
}

function renderOverview(s, usage) {
  const titles = s.titles || {};
  const none = titles.none || {};
  const noneKeys = Object.keys(none);
  const noneTotal = noneKeys.reduce((sum, k) => sum + (none[k] || 0), 0);
  const wanted = s.wanted || {};
  const queued = (wanted.admin || 0) + (wanted.ondemand || 0) + (wanted.push || 0) + (wanted.feed || 0);
  const br = s.breaker || {};
  const pre = s.precompute || {};
  const chans = pre.channels || {};
  const src = titles.source || {};
  const budget = s.budget;
  const haikuCap = s.haikuUsdCap;
  const today = s.today || {};
  const yest = s.yesterday || {};
  const tokens = s.tokens || {};

  const cards = h("div", { class: "cards" },
    card("Titles stored", [
      ["Titles", num(titles.ok)],
      ["No title", num(noneTotal)],
      ["Pending", num(titles.pending)],
      ["Read by server", num(src.server)],
      ["Supplied by clients", num(src.supplied)],
    ]),
    card("No-title reasons", noneKeys.length
      ? noneKeys.map((k) => [k, num(none[k])])
      : [["None recorded", "-"]]),
    card("Fetch queue", [
      ["Queued", num(queued)],
      ["From admin", num(wanted.admin)],
      ["On demand", num(wanted.ondemand)],
      ["Push", num(wanted.push)],
      ["Feed", num(wanted.feed)],
      ["Leased now", num(wanted.leased)],
    ]),
    breakerCard(br),
    card("Look-ahead", [
      ["Channels (manual)", num(chans.manual)],
      ["Channels (api)", num(chans.api)],
      ["Hub subscriptions live", num(pre.hubLive)],
      googleRow(pre),
      ["Queued today", num(pre.queuedToday)],
      ["Gone", num(pre.gone)],
    ]),
    card("Tokens and limits", [
      ["Active tokens", num(tokens.active)],
      ["Revoked tokens", num(tokens.revoked)],
      ["Daily budget", isNum(budget) ? num(budget) + " titles" : "-"],
      ["Daily Haiku cap", isNum(haikuCap) ? usd(haikuCap) + " estimated" : "-"],
      ["Transcript kept", isNum(s.transcriptDays) ? plural(s.transcriptDays, "day", "days") : "-"],
    ]),
  );

  const gen = (d) => num(d.generations) + (isNum(budget) ? " / " + num(budget) : "");
  const haiku = (d) => usd(d.haikuUsd) + (isNum(haikuCap) ? " / " + usd(haikuCap) : "");
  const sup = (d, k) => num((d.supplied || {})[k]);
  const days = h("div", { class: "card wide" },
    h("h4", null, "Today vs yesterday (UTC days)"),
    table(["", { label: "Today", num: true }, { label: "Yesterday", num: true }], [
      ["Generations" + (isNum(budget) ? " (of budget)" : ""), { c: gen(today), cls: "num" }, { c: gen(yest), cls: "num" }],
      ["Haiku spend" + (isNum(haikuCap) ? " (of cap)" : ""), { c: haiku(today), cls: "num", title: COST_NOTE }, { c: haiku(yest), cls: "num", title: COST_NOTE }],
      ["Lookups (reads)", { c: num(today.reads), cls: "num" }, { c: num(yest.reads), cls: "num" }],
      ["Captions from phones", { c: sup(today, "supplier"), cls: "num" }, { c: sup(yest, "supplier"), cls: "num" }],
      ["Captions from fetcher", { c: sup(today, "fetcher"), cls: "num" }, { c: sup(yest, "fetcher"), cls: "num" }],
    ]),
  );
  cards.insertBefore(days, cards.children[3]);

  const usageRows = ((usage && usage.days) || []).map((d) => [
    utcDay(d.day), { c: num(d.runs), cls: "num" }, { c: num(d.ok), cls: "num" }, { c: num(d.none), cls: "num" },
    { c: num(d.errors), cls: "num" }, { c: num(d.supplied), cls: "num" },
    { c: num(d.inputTokens), cls: "num" }, { c: num(d.outputTokens), cls: "num" },
    { c: ms(d.msP50), cls: "num" }, { c: ms(d.msP90), cls: "num" }, { c: ms(d.llmMsP50), cls: "num" },
  ]);
  const usageTable = table([
    "Day (UTC)", { label: "Runs", num: true }, { label: "Titles", num: true }, { label: "None", num: true },
    { label: "Errors", num: true }, { label: "Supplied", num: true },
    { label: "Tokens in", num: true }, { label: "Tokens out", num: true },
    { label: "Median total", num: true }, { label: "p90 total", num: true }, { label: "Median model", num: true },
  ], usageRows, { empty: "No runs recorded yet." });

  const modelRows = ((usage && usage.models) || []).map((m) => [
    dash(m.provider), dash(m.model), { c: num(m.runs), cls: "num" }, { c: num(m.calls), cls: "num" },
    { c: num(m.ok), cls: "num" },
    { c: num(m.inputTokens), cls: "num" }, { c: num(m.outputTokens), cls: "num" },
    { c: usd(m.costUsd), cls: "num", title: COST_NOTE }, { c: ms(m.llmMsP50), cls: "num" },
  ]);
  const modelTable = table([
    "Provider", "Model", { label: "Runs", num: true }, { label: "Calls", num: true },
    { label: "Titles", num: true },
    { label: "Tokens in", num: true }, { label: "Tokens out", num: true },
    { label: "Cost", num: true, title: COST_NOTE }, { label: "Median model", num: true },
  ], modelRows, { empty: "No model calls recorded yet." });

  return [
    h("h2", null, "Now"),
    cards,
    h("h2", null, "Last 14 days"),
    usageTable,
    h("h2", null, "Models"),
    modelTable,
    h("details", null, h("summary", null, "Raw stats"), h("pre", { class: "raw" }, JSON.stringify(s, null, 2))),
  ];
}

/* ---------- generate now (force) ---------- */

function again(sec) {
  return isNum(sec) ? " Asked again after " + timeAndRel(sec) + "." : "";
}
function describeForce(out) {
  const r = out.result;
  const why = out.why === "breaker"
    ? "the YouTube breaker is open"
    : out.why === "pacing" ? "the server is pacing its YouTube reads" : "the server may not read YouTube right now";
  if (out.started === "server") {
    if (r && r.status === "ok") return { kind: "ok", waiting: false, text: "Generated on the server: " + dash(r.title) };
    if (r && r.status === "none") {
      return { kind: "warn", waiting: false, text: "The server read YouTube and found no title to make: " + dash(r.reason) + "." + again(r.retryAfter) };
    }
    if (r && r.status === "need") {
      return { kind: "warn", waiting: true, text: "YouTube blocked the server. The video is now first in the fetcher queue, usually picked up within a minute or two; waiting for a run." + again(r.retryAfter) };
    }
    if (r && r.status === "pending") {
      return { kind: "warn", waiting: true, text: "The server is still working on it; waiting for a run." };
    }
    return { kind: "ok", waiting: false, text: "The server read YouTube just now." };
  }
  if (out.started === "queued") {
    return { kind: "warn", waiting: true, text: "Queued first for the fetcher because " + why + "." + (isNum(out.retryAfter) ? " The server may try again " + timeAndRel(out.retryAfter) + "." : "") + " The fetcher usually picks it up within a minute or two." };
  }
  if (out.started === "inflight") {
    return { kind: "warn", waiting: true, text: "Someone is generating this video right now; waiting for the run." };
  }
  if (out.started === "paused") {
    return { kind: "err", waiting: false, text: "Paused: today's budget is used up." + (isNum(out.retryAfter) ? " Try again " + timeAndRel(out.retryAfter) + "." : "") };
  }
  if (out.started === "full") {
    return { kind: "err", waiting: false, text: "The queue is full of videos people asked for, so this one was not added and its stored answer was kept." + (isNum(out.retryAfter) ? " Try again " + timeAndRel(out.retryAfter) + "." : "") };
  }
  return { kind: "warn", waiting: false, text: "Unexpected answer: " + JSON.stringify(out) };
}

async function forceVideo(input, button) {
  if (button) button.disabled = true;
  try {
    const out = await api("/admin/api/force", "POST", { video: input });
    const d = describeForce(out);
    lastForce = { id: out.videoId, text: d.text, kind: d.kind, waiting: d.waiting };
    videosDirty = true;
    openVideo(out.videoId);
  } catch (e) {
    if (e && e.message === "bad_video") show("That is not a video id or a YouTube link.", "err");
    else fail(e);
  } finally {
    if (button) button.disabled = false;
  }
}

/* ---------- purge ---------- */

function idFromInput(raw) {
  const s = raw.trim();
  if (/^[A-Za-z0-9_-]{11}$/.test(s)) return s;
  try {
    const u = new URL(s);
    if (u.hostname === "youtu.be") return u.pathname.slice(1, 12);
    const v = u.searchParams.get("v");
    if (v) return v;
    const parts = u.pathname.split("/");
    for (let i = 0; i < parts.length - 1; i++) {
      if (["shorts", "embed", "live", "v"].indexOf(parts[i]) >= 0 && /^[A-Za-z0-9_-]{11}$/.test(parts[i + 1])) {
        return parts[i + 1];
      }
    }
  } catch (e) {
    return "";
  }
  return "";
}

/** Shows a one-row "are you sure" in place of a button; runs action on yes. */
function confirmRow(host, question, yesLabel, action) {
  host.replaceChildren();
  const yes = h("button", { type: "button" }, yesLabel);
  const no = h("button", { type: "button" }, "Cancel");
  const row = h("span", { class: "confirm" }, question, yes, no);
  yes.addEventListener("click", async () => {
    yes.disabled = true;
    no.disabled = true;
    try {
      await action();
    } finally {
      row.remove();
    }
  });
  no.addEventListener("click", () => row.remove());
  host.append(row);
  no.focus();
}

async function doPurge(id) {
  try {
    const out = await api("/admin/api/purge", "POST", { videoId: id });
    videosDirty = true;
    return { purged: !!out.purged };
  } catch (e) {
    fail(e);
    return null;
  }
}
function purgeNotice(id, out) {
  show(out.purged ? "Purged " + id + "." : "Nothing was stored for " + id + ".", out.purged ? "ok" : "warn");
}

/* ---------- videos list ---------- */

const list = { rows: [], next: null, total: 0, seq: 0, timer: null, loaded: false };
let videosBuilt = false;

function buildVideosView() {
  const box = $("view-videos");
  const forceIn = h("input", { id: "force-in", class: "grow", placeholder: "YouTube video id or link", maxLength: 300, autocomplete: "off" });
  const forceBtn = h("button", { type: "submit" }, "Generate now");
  const forceForm = h("form", { class: "row", onsubmit: (ev) => {
    ev.preventDefault();
    const v = forceIn.value.trim();
    if (v) forceVideo(v, forceBtn);
  } }, forceIn, forceBtn);

  const q = h("input", { id: "f-q", type: "search", class: "grow", placeholder: "Search id, title or channel", autocomplete: "off" });
  const status = h("select", { id: "f-status", title: "Status" },
    h("option", { value: "" }, "any status"), h("option", { value: "ok" }, "ok"),
    h("option", { value: "none" }, "none"), h("option", { value: "pending" }, "pending"));
  const reason = h("select", { id: "f-reason", title: "Reason (for status none)", disabled: true },
    h("option", { value: "" }, "any reason"), REASONS.map((x) => h("option", { value: x }, x)));
  const source = h("select", { id: "f-source", title: "Source" },
    h("option", { value: "" }, "any source"), h("option", { value: "server" }, "server"),
    h("option", { value: "supplied" }, "supplied"));
  const count = h("span", { id: "f-count", class: "muted" });

  const apply = () => { clearTimeout(list.timer); loadVideos(true); };
  q.addEventListener("input", () => { clearTimeout(list.timer); list.timer = setTimeout(apply, 300); });
  q.addEventListener("keydown", (ev) => { if (ev.key === "Enter") { ev.preventDefault(); apply(); } });
  status.addEventListener("change", () => {
    reason.disabled = status.value !== "none";
    if (reason.disabled) reason.value = "";
    apply();
  });
  reason.addEventListener("change", apply);
  source.addEventListener("change", apply);

  const more = h("button", { id: "more", type: "button", hidden: true, onclick: () => loadVideos(false) }, "Load more");
  const body = h("tbody", { id: "videos-body" });
  const heads = ["When", "Video", "Original title", "Result", "Channel", "Source", "Model",
    { label: "Tokens in / out", num: true }, { label: "Cost", num: true, title: COST_NOTE },
    { label: "Time (model)", num: true }];
  const cols = ["c-when", "c-video", "c-orig", "c-result", "c-chan", "c-src", "c-model", "c-tok", "c-cost", "c-time"];
  const tbl = h("div", { class: "scroll" }, h("table", { class: "fixed" },
    h("colgroup", null, cols.map((c) => h("col", { class: c }))),
    h("thead", null, h("tr", null, heads.map((x) => h("th", { class: x.num ? "num" : "", title: x.title }, x.label || x)))), body));

  const purgeIn = h("input", { id: "vid", placeholder: "video id or link", maxLength: 300, autocomplete: "off" });
  const purgeHost = h("span");
  const purgeForm = h("form", { class: "row", onsubmit: (ev) => {
    ev.preventDefault();
    const id = idFromInput(purgeIn.value);
    if (!id) { show("That is not a video id or a YouTube link.", "err"); return; }
    confirmRow(purgeHost, "Purge answer, queue entry and runs of " + id + "?", "Yes, purge", async () => {
      const out = await doPurge(id);
      if (out) { purgeIn.value = ""; loadVideos(true); purgeNotice(id, out); }
    });
  } }, purgeIn, h("button", { type: "submit" }, "Purge"), purgeHost);

  box.append(
    h("h2", null, "Generate now"),
    forceForm,
    h("p", { class: "muted" }, "Forcing never skips the community-title or public check, so a video can still come back as none."),
    h("h2", null, "Videos"),
    h("div", { class: "row" }, q, status, reason, source, count),
    tbl,
    h("div", { class: "row" }, more),
    h("details", null, h("summary", null, "Purge a video by id"),
      h("p", { class: "muted" }, "Removes the stored answer, the queue entry and the run history of one video."), purgeForm),
  );
  videosBuilt = true;
}

function loadVideosView(r, seq, forced) {
  if (!videosBuilt) buildVideosView();
  if (videosDirty || forced || !list.loaded) loadVideos(true);
}

function videoQuery(before) {
  const p = new URLSearchParams();
  p.set("limit", "50");
  if (before) p.set("before", before);
  const f = { status: $("f-status").value, reason: $("f-reason").value, source: $("f-source").value, q: $("f-q").value.trim() };
  for (const k of Object.keys(f)) if (f[k]) p.set(k, f[k]);
  return p.toString();
}

async function loadVideos(reset) {
  const my = ++list.seq;
  const body = $("videos-body");
  try {
    const data = await api("/admin/api/videos?" + videoQuery(reset ? "" : list.next));
    if (my !== list.seq) return;
    if (reset) { list.rows = []; body.replaceChildren(); }
    const rows = data.videos || [];
    list.rows = list.rows.concat(rows);
    list.next = data.next || null;
    list.total = data.total;
    list.loaded = true;
    videosDirty = false;
    rows.forEach((v) => body.append(videoRow(v)));
    if (!list.rows.length) {
      body.append(h("tr", null, h("td", { colspan: 10, class: "muted" }, "No videos match.")));
    }
    $("f-count").textContent = "showing " + num(list.rows.length) + " of " + num(list.total);
    $("more").hidden = !list.next;
  } catch (e) {
    fail(e);
  }
}

function videoRow(v) {
  const run = v.run || null;
  const when = v.updatedAt;
  const resCls = v.status === "ok" ? "" : v.status === "none" ? "muted" : "warn";
  const res = resultText(v);
  const tr = h("tr", { class: "click" },
    td({ c: fmtTime(when).slice(0, 16), cls: "nowrap", title: isoTime(when) }),
    td({ c: [videoLink(v.videoId), " ", h("small", null, ytLink(v.videoId, "YouTube"))], cls: "nowrap" }),
    td(cut(run && run.originalTitle)),
    td({ c: h("span", { class: "cut " + resCls, title: res }, res) }),
    td(cut(run && run.channel)),
    td(dash(v.source)),
    td({ c: cut(v.model), title: v.provider || "" }),
    td({ c: run ? pair(run.inputTokens, run.outputTokens) : "-", cls: "num" }),
    td({ c: run ? usd(run.costUsd) : "-", cls: "num", title: COST_NOTE }),
    td({ c: run ? ms(run.msTotal) + " (" + ms(run.msLlm) + ")" : "-", cls: "num" }),
  );
  tr.addEventListener("click", (ev) => {
    if (ev.target && ev.target.closest && ev.target.closest("a")) return;
    openVideo(v.videoId);
  });
  return tr;
}

/* ---------- video detail ---------- */

const detail = { id: "", sig: "" };

function sigOf(d) {
  const runs = d.runs || [];
  return (runs[0] ? runs[0].id : "") + "|" + runs.length + "|" + (d.current ? d.current.updatedAt : "") + "|" + (d.queue ? d.queue.attempts : "");
}

function stopPoll() {
  if (pollTimer !== null) clearInterval(pollTimer);
  pollTimer = null;
}

function startPoll(id, seq) {
  stopPoll();
  const started = Date.now();
  const note = $("poll-note");
  if (note) note.textContent = "Checking for a new run every 5 s, for up to 3 minutes.";
  pollTimer = setInterval(async () => {
    if (seq !== routeSeq) { stopPoll(); return; }
    if (Date.now() - started > POLL_MAX_MS) {
      stopPoll();
      const n = $("poll-note");
      if (n) n.textContent = "Stopped checking after 3 minutes. Press Refresh to look again.";
      return;
    }
    try {
      const d = await api("/admin/api/videos/" + encodeURIComponent(id));
      if (seq !== routeSeq) return;
      if (sigOf(d) !== detail.sig) {
        const grew = (d.runs || []).length !== (detail.runs || []).length || ((d.runs || [])[0] || {}).id !== ((detail.runs || [])[0] || {}).id;
        if (grew) {
          stopPoll();
          videosDirty = true;
          if (lastForce && lastForce.id === id) lastForce.waiting = false;
        }
        renderDetail(id, d, seq, grew);
        if (pollTimer !== null) {
          const n = $("poll-note");
          if (n) n.textContent = "Checking for a new run every 5 s, for up to 3 minutes.";
        }
      }
    } catch (e) {
      if (e && e.status === 404) return;
      stopPoll();
      fail(e);
    }
  }, POLL_MS);
}

async function loadDetail(r, seq) {
  const id = r.id;
  const box = $("view-video");
  box.replaceChildren(h("p", { class: "muted" }, "Loading..."));
  try {
    let data;
    try {
      data = await api("/admin/api/videos/" + encodeURIComponent(id));
    } catch (e) {
      if (e && e.status === 404) data = { videoId: id, current: null, queue: null, runs: [], missing: true };
      else throw e;
    }
    if (seq !== routeSeq) return;
    renderDetail(id, data, seq, false);
    if (lastForce && lastForce.id === id && lastForce.waiting) startPoll(id, seq);
  } catch (e) {
    box.replaceChildren(h("p", null, h("a", { href: "#videos" }, "Back to videos")));
    fail(e);
  }
}

function renderDetail(id, d, seq, fresh) {
  detail.id = id;
  detail.sig = sigOf(d);
  detail.runs = d.runs || [];
  const box = $("view-video");
  const cur = d.current;
  const q = d.queue;
  const runs = d.runs || [];

  const noticeHost = h("div", { id: "force-notice" });
  if (lastForce && lastForce.id === id) {
    noticeHost.append(h("div", { class: "notice " + lastForce.kind },
      h("strong", null, "Generate now: "), lastForce.text,
      lastForce.waiting ? h("div", { class: "muted", id: "poll-note" }) : null));
  }
  if (fresh) noticeHost.append(h("div", { class: "notice ok" }, "A new run was recorded."));

  const confirmHost = h("span");
  const regen = h("button", { type: "button", id: "regen" }, "Regenerate");
  regen.addEventListener("click", async () => {
    regen.disabled = true;
    try {
      const out = await api("/admin/api/force", "POST", { video: id });
      const f = describeForce(out);
      lastForce = { id: out.videoId, text: f.text, kind: f.kind, waiting: f.waiting };
      videosDirty = true;
      openVideo(out.videoId);
    } catch (e) {
      fail(e);
    } finally {
      regen.disabled = false;
    }
  });
  const purge = h("button", { type: "button", id: "purge" }, "Purge");
  purge.addEventListener("click", () => {
    confirmRow(confirmHost, "Purge the answer, queue entry and all runs?", "Yes, purge", async () => {
      const out = await doPurge(id);
      if (out) { lastForce = null; openVideo(id); purgeNotice(id, out); }
    });
  });

  const head = h("div", { class: "row" },
    h("a", { href: "#videos" }, "Back to videos"),
    h("strong", null, h("code", null, id)),
    ytLink(id, "Open on YouTube"),
    regen, purge, confirmHost);

  const parts = [head, noticeHost, h("h2", null, "Current answer")];
  if (!cur) {
    parts.push(h("p", { class: "muted" }, d.missing
      ? "Nothing is known about this video: no stored answer, not queued, no runs."
      : "No stored answer."));
  } else {
    const line = cur.status === "ok"
      ? dash(cur.title)
      : cur.status === "none"
        ? "none: " + dash(cur.reason) + (cur.detail ? " (" + cur.detail + ")" : "")
        : "pending";
    parts.push(
      h("p", { class: "answer" }, line),
      kv([
        ["Status", badge(cur.status, cur.status === "ok" ? "good" : cur.status === "none" ? "warn" : "")],
        ["Asked again after", cur.status === "ok" ? "-" : timeAndRel(cur.retryAfter)],
        ["Language", dash(cur.language)],
        ["Track", dash(cur.track)],
        ["Source", dash(cur.source)],
        ["Provider / model", dash(cur.provider) + " / " + dash(cur.model)],
        ["Attempts", num(cur.attempts)],
        ["Created", timeAndRel(cur.createdAt)],
        ["Updated", timeAndRel(cur.updatedAt)],
      ]));
  }
  if (q) {
    parts.push(h("h2", null, "In the fetcher queue"), kv([
      ["Origin", dash(q.origin)],
      ["Due", dueText(q.notBefore)],
      ["Leased until", leaseText(q.leasedUntil)],
      ["Attempts", num(q.attempts)],
      ["Queued", timeAndRel(q.createdAt)],
    ]));
  }
  parts.push(h("h2", null, "Runs (" + num(runs.length) + ")"));
  if (!runs.length) {
    parts.push(h("p", { class: "muted" }, "No run recorded (processed before run recording began)."));
  }
  runs.forEach((run) => parts.push(runBlock(run)));
  box.replaceChildren(...parts);
}

function group(title, pairs) {
  return h("div", null, h("h4", null, title), kv(pairs));
}

function runBlock(run) {
  const v = run.video;
  const t = run.transcript;
  const m = run.llm;
  const ms2 = run.ms || {};
  const outCls = run.outcome === "ok" ? "good" : run.outcome === "error" ? "bad" : "warn";
  let line;
  if (run.outcome === "ok") line = dash(run.title);
  else line = run.outcome + ": " + dash(run.reason) + (run.detail ? " (" + run.detail + ")" : "");

  const videoPairs = v
    ? [
        ["Original title", dash(v.title)],
        ["Channel", h("span", { title: v.channelId || "" }, dash(v.channel))],
        ["Length", dur(v.lengthSeconds)],
        ["Views", num(v.viewCount)],
      ]
    : [["Video facts", "details not kept"]];

  let coverage = "-";
  if (t) coverage = t.sampled ? "sampled (long video: start, middle samples, end)" : "complete";
  const transcriptPairs = t
    ? [
        ["Language", dash(t.language)],
        ["Track", t.track === "asr" ? "asr (auto captions)" : t.track === "manual" ? "manual captions" : dash(t.track)],
        ["Characters sent", num(t.chars)],
        ["Speech characters", num(t.speechChars)],
        ["Coverage", coverage],
      ]
    : [["Transcript", "none read"]];

  const modelPairs = m
    ? [
        ["Provider", dash(m.provider)],
        ["Model", dash(m.model)],
        ["Attempts", num(m.attempts)],
        ["Tokens in", num(m.inputTokens)],
        ["Tokens out", num(m.outputTokens)],
        ["Cost", usd(m.costUsd), "", COST_NOTE],
      ]
    : [["Model", "not called"]];

  const block = h("article", { class: "run" },
    h("div", { class: "run-head" },
      h("h3", null, fmtTime(run.at)),
      h("span", { class: "muted" }, rel(run.at)),
      badge(run.outcome, outCls),
      badge("origin: " + dash(run.origin)),
      badge("source: " + dash(run.source))),
    h("p", { class: "answer " + (run.outcome === "ok" ? "" : outCls) }, line),
    h("div", { class: "facts" },
      group("Run", [
        ["Community check", dash(run.community)],
        ["Prompt version", dash(run.promptVersion)],
        ["Run id", dash(run.id)],
      ]),
      group("Video", videoPairs),
      group("Transcript", transcriptPairs),
      group("Model", modelPairs),
      group("Timings", [
        ["Total", ms(ms2.total)],
        ["Read", ms(ms2.read)],
        ["Model", ms(ms2.llm)],
      ])));

  if (m && Array.isArray(m.steps) && m.steps.length) {
    block.append(h("h4", null, "Model steps"), table(
      ["Round", "Provider", "Model", { label: "Time", num: true }, { label: "Tokens in / out", num: true }, "Result", "Note", "Answer"],
      m.steps.map((s) => [
        { c: num(s.round), cls: "num" }, dash(s.provider), dash(s.model), { c: ms(s.ms), cls: "num" },
        { c: pair(s.inputTokens, s.outputTokens), cls: "num" },
        badge(s.result, s.result === "ok" ? "good" : s.result === "declined" ? "warn" : "bad"),
        cut(s.note, "l"), cut(s.answer, "l"),
      ])));
  }
  block.append(transcriptBox(t));
  return block;
}

function transcriptBox(t) {
  const wrap = h("div");
  if (!t) {
    wrap.append(h("p", { class: "muted" }, "No transcript was read for this run."));
    return wrap;
  }
  wrap.append(h("h4", null, "Transcript given to the model"));
  if (t.text === null || t.text === undefined) {
    wrap.append(h("p", { class: "muted" },
      "The text was removed after the retention period (" + num(t.chars) + " characters were sent)."));
    return wrap;
  }
  const pre = h("pre", { class: "transcript", tabIndex: 0 }, t.text);
  const btn = h("button", { type: "button" }, "Copy");
  const flash = (text) => {
    btn.textContent = text;
    setTimeout(() => { btn.textContent = "Copy"; }, 1500);
  };
  btn.addEventListener("click", async () => {
    try {
      await navigator.clipboard.writeText(t.text);
      flash("Copied");
    } catch (e) {
      const sel = window.getSelection();
      const range = document.createRange();
      range.selectNodeContents(pre);
      sel.removeAllRanges();
      sel.addRange(range);
      let ok = false;
      try { ok = document.execCommand("copy"); } catch (e2) { ok = false; }
      flash(ok ? "Copied" : "Selected, press copy");
    }
  });
  wrap.append(
    h("div", { class: "row" }, btn,
      h("span", { class: "muted" }, num(t.text.length) + " characters shown"),
      t.sampled ? h("span", { class: "warn" }, "Sampled: this video was long, so this is the start, samples of the middle and the end, not the whole transcript.") : null),
    pre);
  return wrap;
}

/* ---------- queue ---------- */

async function loadQueue(r, seq) {
  const box = $("view-queue");
  if (!box.firstChild) box.append(h("p", { class: "muted" }, "Loading..."));
  try {
    const data = await api("/admin/api/queue?limit=200");
    if (seq !== routeSeq) return;
    const rows = (data.queue || []).map((q) => [
      { c: videoLink(q.videoId), cls: "nowrap" },
      dash(q.origin),
      { c: dueText(q.notBefore), title: aheadIso(q.notBefore), cls: "nowrap" },
      { c: isAhead(q.leasedUntil) ? timeAndRel(q.leasedUntil) : "-", title: aheadIso(q.leasedUntil), cls: "nowrap" },
      { c: num(q.attempts), cls: "num" },
      { c: fmtTime(q.createdAt), title: isoTime(q.createdAt), cls: "nowrap" },
    ]);
    box.replaceChildren(
      h("h2", null, "Fetcher queue"),
      h("p", { class: "muted", id: "queue-count" },
        "showing " + num(rows.length) + " of " + num(data.total)),
      table(["Video", "Origin", "Due", "Leased until", { label: "Attempts", num: true }, "Queued at"], rows,
        { empty: "The queue is empty." }));
  } catch (e) {
    clearLoading(box);
    fail(e);
  }
}

/* ---------- tokens ---------- */

let tokensBuilt = false;

function buildTokensView() {
  const box = $("view-tokens");
  const label = h("input", { id: "label", placeholder: "label", maxLength: 80, required: true });
  const role = h("select", { id: "role" }, ["reader", "supplier", "fetcher"].map((x) => h("option", { value: x }, x)));
  const form = h("form", { class: "row", onsubmit: async (ev) => {
    ev.preventDefault();
    try {
      const made = await api("/admin/api/tokens", "POST", { label: label.value, role: role.value });
      $("fresh-token").textContent = made.token;
      $("fresh").hidden = false;
      label.value = "";
      await loadTokens(null, routeSeq);
    } catch (e) {
      fail(e);
    }
  } }, label, role, h("button", { type: "submit" }, "Create token"));
  box.append(
    h("h2", null, "Tokens"),
    form,
    h("p", { id: "fresh", hidden: true }, "Copy it now, it is not shown again: ", h("code", { id: "fresh-token" })),
    h("div", { id: "tokens-table" }),
  );
  tokensBuilt = true;
}

async function loadTokens(r, seq) {
  if (!tokensBuilt) buildTokensView();
  try {
    const data = await api("/admin/api/tokens");
    if (seq !== routeSeq) return;
    const rows = data.tokens.map((t) => {
      const roleCell = h("td");
      if (t.revokedAt) {
        roleCell.textContent = t.role;
      } else {
        const select = h("select", null, ["reader", "supplier", "fetcher"].map((x) =>
          h("option", { value: x, selected: x === t.role }, x)));
        select.addEventListener("change", async () => {
          try {
            await api("/admin/api/tokens/" + encodeURIComponent(t.id), "PATCH", { role: select.value });
          } catch (e) {
            fail(e);
          }
          await loadTokens(null, routeSeq);
        });
        roleCell.append(select);
      }
      const action = h("td");
      if (!t.revokedAt) {
        action.append(h("button", { type: "button", onclick: async () => {
          try {
            await api("/admin/api/tokens/" + encodeURIComponent(t.id), "DELETE");
            await loadTokens(null, routeSeq);
          } catch (e) {
            fail(e);
          }
        } }, "Revoke"));
      }
      return h("tr", null, td(t.id), td(t.label), roleCell,
        td({ c: fmtTime(t.createdAt), title: isoTime(t.createdAt), cls: "nowrap" }),
        td(t.revokedAt ? "revoked" : "active"), action);
    });
    $("tokens-table").replaceChildren(table(["Id", "Label", "Role", "Created", "Status", ""], rows,
      { empty: "No tokens yet." }));
  } catch (e) {
    fail(e);
  }
}

/* ---------- start ---------- */

$("reload").addEventListener("click", () => location.reload());
$("refresh").addEventListener("click", () => {
  const r = parseHash();
  const seq = ++routeSeq;
  stopPoll();
  show("");
  if (r.view === "videos") loaders.videos(r, seq, true);
  else {
    loaders[r.view](r, seq, true);
  }
});
window.addEventListener("hashchange", route);
route();
</script>
</body>
</html>
`;
}
