import type { TranscriptSegment, TranscriptText } from "../types.ts";

export const DEFAULT_BUDGET_CHARS = 32000;
const HEAD_SHARE = 0.25;
const TAIL_SHARE = 0.1;
const MIDDLE_SHARE = 0.65;
const WINDOWS = 12;
const SEP = " [...] ";

/** Strip sound tags and speaker markers; segments left empty are dropped, repeats collapsed. */
function clean(segments: TranscriptSegment[]): TranscriptSegment[] {
  const out: TranscriptSegment[] = [];
  let prev = "";
  for (const seg of segments) {
    const text = seg.text
      .replace(/\[[^\]]*\]/g, " ")
      .replace(/\([^)]*\)/g, " ")
      .replace(/>{2,}/g, " ")
      .replace(/\s+/g, " ")
      .trim();
    if (!text || text === prev) continue;
    prev = text;
    out.push({ tMs: seg.tMs, text });
  }
  return out;
}

export function formatTime(ms: number): string {
  const total = Math.max(0, Math.floor(ms / 1000));
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = total % 60;
  const ss = String(s).padStart(2, "0");
  return h > 0 ? `${h}:${String(m).padStart(2, "0")}:${ss}` : `${m}:${ss}`;
}

function formatDuration(sec: number): string {
  const h = Math.floor(sec / 3600);
  const m = Math.floor((sec % 3600) / 60);
  if (h > 0) return `${h}h${String(m).padStart(2, "0")}m`;
  if (m > 0) return `${m}m`;
  return `${Math.max(0, Math.floor(sec))}s`;
}

/** Cut to at most `max` chars, backing up to a word boundary when one is close. */
function cutEnd(s: string, max: number): string {
  if (s.length <= max) return s;
  const cut = s.slice(0, max);
  const sp = cut.lastIndexOf(" ");
  return (sp > max * 0.8 ? cut.slice(0, sp) : cut).trim();
}

/** Take the last `max` chars, starting on a word boundary when one is close. */
function cutStart(s: string, max: number): string {
  if (s.length <= max) return s;
  const cut = s.slice(s.length - max);
  const sp = cut.indexOf(" ");
  return (sp >= 0 && sp < max * 0.2 ? cut.slice(sp + 1) : cut).trim();
}

export function buildTranscriptText(
  segments: TranscriptSegment[],
  lengthSeconds: number,
  budgetChars: number = DEFAULT_BUDGET_CHARS,
): TranscriptText {
  const segs = clean(segments);
  const full = segs.map((s) => s.text).join(" ");
  const speechChars = full.length;
  if (speechChars <= budgetChars) return { text: full, speechChars, sampled: false };

  // start[i] is the offset of segment i inside `full`.
  const start: number[] = [];
  let pos = 0;
  for (const s of segs) {
    start.push(pos);
    pos += s.text.length + 1;
  }

  const headChars = Math.floor(budgetChars * HEAD_SHARE);
  const tailChars = Math.floor(budgetChars * TAIL_SHARE);
  const head = cutEnd(full, headChars);
  const tail = cutStart(full, tailChars);

  // Middle candidates: whole segments strictly after the head and before the tail.
  const firstMid = start.findIndex((o) => o >= headChars);
  const tailOffset = full.length - tail.length;
  let lastMid = start.length - 1;
  while (lastMid >= 0 && (start[lastMid] ?? 0) >= tailOffset) lastMid--;

  const winChars = Math.floor((budgetChars * MIDDLE_SHARE) / WINDOWS);
  const parts: string[] = [head];
  let excerpts = 0;

  if (firstMid >= 0 && lastMid >= firstMid) {
    const t0 = segs[firstMid]?.tMs ?? 0;
    const t1 = segs[lastMid]?.tMs ?? t0;
    let cursor = firstMid;
    for (let i = 0; i < WINDOWS; i++) {
      const target = t0 + ((t1 - t0) * (i + 0.5)) / WINDOWS;
      let idx = cursor;
      while (idx < lastMid && (segs[idx]?.tMs ?? 0) < target) idx++;
      if (idx > lastMid) break;

      const marker = `[${formatTime(segs[idx]?.tMs ?? 0)}] `;
      const room = winChars - marker.length - SEP.length;
      let body = "";
      let j = idx;
      while (j <= lastMid) {
        const next = body ? `${body} ${segs[j]?.text ?? ""}` : (segs[j]?.text ?? "");
        if (next.length > room) {
          if (!body) body = cutEnd(next, room);
          break;
        }
        body = next;
        j++;
      }
      if (!body) break;
      j = Math.max(j, idx + 1);
      parts.push(marker + body);
      excerpts++;
      cursor = Math.min(j, lastMid);
      if (j > lastMid) break;
    }
  }
  parts.push(tail);

  const note =
    `(sampled transcript: opening, ${excerpts} excerpt${excerpts === 1 ? "" : "s"} ` +
    `and ending of a ${formatDuration(lengthSeconds)} video)`;
  return { text: `${note}\n${parts.join(SEP)}`, speechChars, sampled: true };
}
