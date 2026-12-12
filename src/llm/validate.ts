export type ValidationResult =
  | { ok: true; title: string }
  | { ok: false; declined: true; reason: string }
  | { ok: false; declined: false; problem: string };

export interface ValidationContext {
  originalTitle: string;
}

export const MAX_TITLE_CHARS = 100;

const BAIT_PHRASES: ReadonlyArray<readonly [RegExp, string]> = [
  [/you\s+won'?t\s+believe/i, "you won't believe"],
  [/\bshocking\b/i, "shocking"],
  [/\binsane\b/i, "insane"],
  [/\bmind[\s-]?blowing\b/i, "mind-blowing"],
  [/\bgone\s+wrong\b/i, "gone wrong"],
  [/\bmust[\s-]see\b/i, "must see"],
  [/\bthis\s+is\s+why\b/i, "this is why"],
  [/\bwhat\s+happens\s+next\b/i, "what happens next"],
];

/**
 * Wording that describes an advertisement inside the video. Kept narrow on purpose: a video
 * about sponsorship itself ("How YouTube sponsorships work") must still get its title.
 */
const SPONSOR_MENTION =
  /\b(?:sponsor(?:ed|ship)?|ad|advert|advertisement)\s+(?:read|segment|spot|plug|message)s?\b|\bsponsored\s+by\b|\bbrought\s+to\s+you\s+by\b|\bpromo\s+code\b/i;

/**
 * Openings that name the kind of video instead of its subject ("Commentary on ..."). They are
 * cut rather than refused, because what follows is already the title. Only labels that add
 * nothing are listed: "Review of", "Summary of" and "Comparing" say something about the video.
 */
const LABEL_OPENERS: readonly RegExp[] = [
  /^(?:(?:a|an|some|my)\s+)?(?:(?:brief|quick|short|few)\s+)?(?:commentary\s+(?:on|about)|discussion\s+(?:of|on|about)|thoughts\s+(?:on|about)|overview\s+of)\s+/i,
  /^an?\s+(?:(?:brief|quick|short|closer)\s+)?(?:look\s+at|video\s+(?:about|on))\s+/i,
  /^(?:talking\s+about|discussing)\s+/i,
];

// Typographic characters written as escapes so this file stays ASCII.
const TYPOGRAPHIC: ReadonlyArray<readonly [RegExp, string]> = [
  [/[\u2018\u2019\u201A\u201B\u2032]/g, "'"],
  [/[\u201C\u201D\u201E\u201F\u2033]/g, '"'],
  [/[\u2010-\u2015\u2212]/g, "-"],
  [/\u2026/g, "..."],
];

const SURROUNDING_QUOTES = ["'", '"'];

// Scripts written without spaces between words: a one-token title is normal there.
const UNSPACED_SCRIPTS =
  /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Thai}\p{Script=Lao}\p{Script=Khmer}\p{Script=Myanmar}]/u;

const PICTOGRAPHIC = /\p{Extended_Pictographic}|\p{Emoji_Presentation}|\p{So}|\u200D|\uFE0F/u;

/** First JSON object found in `text`, tolerating code fences and surrounding prose. */
function extractJsonObject(text: string): Record<string, unknown> | null {
  const starts: number[] = [];
  for (let i = 0; i < text.length; i++) if (text[i] === "{") starts.push(i);
  for (const start of starts) {
    for (let end = text.lastIndexOf("}"); end > start; end = text.lastIndexOf("}", end - 1)) {
      try {
        const parsed: unknown = JSON.parse(text.slice(start, end + 1));
        if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
          return parsed as Record<string, unknown>;
        }
      } catch {
        // try a shorter slice
      }
    }
  }
  return null;
}

function stripFence(text: string): string {
  return text.replace(/^\s*```[a-zA-Z]*\s*/, "").replace(/\s*```\s*$/, "");
}

/** Make a model-written title uniform. Does not touch letter case. */
export function normaliseTitle(input: string): string {
  let t = input;
  for (const [re, rep] of TYPOGRAPHIC) t = t.replace(re, rep);
  t = t.replace(/\s+/g, " ").trim();
  const first = t[0];
  if (
    first !== undefined &&
    SURROUNDING_QUOTES.includes(first) &&
    t.length >= 2 &&
    t.endsWith(first) &&
    !t.slice(1, -1).includes(first)
  ) {
    t = t.slice(1, -1).trim();
  }
  // DeArrow's ">" prefix protects a word from its formatter; we never want it in output.
  t = t.replace(/(^|[\s([])>(?=[\p{L}\p{N}])/gu, "$1");
  // Keep dotted acronyms such as "U.S." and ellipses.
  if (t.endsWith(".") && !t.endsWith("..") && !/(?:\b\p{L}\.){2,}$/u.test(t)) {
    t = t.slice(0, -1).trimEnd();
  }
  return t;
}

/**
 * Drops a label opener ("Commentary on", "A look at") so the title starts with its subject.
 * Left alone when less than two words would remain: that is not a title any more.
 */
export function stripLabelOpener(title: string): string {
  for (const opener of LABEL_OPENERS) {
    const rest = title.replace(opener, "");
    if (rest !== title) return rest.split(" ").length >= 2 ? rest : title;
  }
  return title;
}

/** "Part 2", "Pt. 2", "Episode 14", "Ep 14": the number the original title gives the video. */
const PART_MARKER = /\b(?:part|pt|episode|ep)\b\.?\s*#?\s*(\d{1,3})(?!\d)/i;

/**
 * A video that the original title numbers as a part keeps the number, so it can be told apart
 * from the other parts. Only a spelled-out marker counts here. A bare number ("Tier list 2")
 * could as well belong to a name (Fallout 4), so that case is left to the prompt.
 */
export function keepPartNumber(title: string, originalTitle: string): string {
  const found = PART_MARKER.exec(originalTitle)?.[1];
  if (found === undefined) return title;
  const part = Number(found);
  const shown = (title.match(/\d+/g) ?? []).some((digits) => Number(digits) === part);
  if (shown || /\b(?:part|episode)\b/i.test(title)) return title;
  const numbered = /[?!]$/.test(title) ? `${title} (part ${part})` : `${title}, part ${part}`;
  return numbered.length <= MAX_TITLE_CHARS ? numbered : title;
}

/**
 * Sentence case starts with a capital. Small models sometimes forget it; fixing that here is
 * cheaper than a retry. A first word with a capital inside it (iPhone, eBay) is left alone.
 */
export function capitaliseFirst(title: string): string {
  const word = /^[^\p{L}\p{N}]*([\p{L}\p{N}]+)/u.exec(title)?.[1];
  if (word === undefined || !/^\p{Ll}+$/u.test(word)) return title;
  const at = title.indexOf(word);
  return title.slice(0, at) + word.charAt(0).toUpperCase() + title.slice(at + 1);
}

function letterTokens(text: string): string[] {
  return text.match(/[\p{L}\p{N}]+/gu) ?? [];
}

function isAllCapsWord(token: string): boolean {
  return !/\p{Ll}/u.test(token) && (token.match(/\p{Lu}/gu)?.length ?? 0) >= 4;
}

/** Long prepositions and conjunctions, which some Title Case styles leave in lower case. */
const LONG_SMALL_WORDS = new Set(
  (
    "about above across after against along although among around because before behind below " +
    "beneath beside besides between beyond despite during except inside outside since though " +
    "through throughout toward towards under underneath unless until versus where whether " +
    "which while within without"
  ).split(" "),
);

/** An ordinary word of five letters or more in lower case: no Title Case style writes one. */
function isLongPlainWord(token: string): boolean {
  const letters = token.replace(/[^\p{L}]/gu, "");
  return letters.length >= 5 && /^\p{Ll}+$/u.test(letters) && !LONG_SMALL_WORDS.has(letters);
}

function looksLikeTitleCase(title: string): boolean {
  const tokens = title.split(" ");
  if (tokens.length < 5) return false;
  let considered = 0;
  let capitalised = 0;
  let afterSeparator = false;
  for (const [i, token] of tokens.entries()) {
    if (!/\p{L}/u.test(token)) {
      // A bare "-" or "|" starts a new segment.
      afterSeparator = true;
      continue;
    }
    const startsSegment = afterSeparator;
    afterSeparator = token.endsWith(":");
    if (i === 0 || startsSegment) continue;
    // A title made mostly of names ("Comparing Mont Blanc Legend Spirit and Rasasi Hawas Ice
    // fragrances") has many capitals and is still sentence case: the plain word gives it away.
    if (isLongPlainWord(token)) return false;
    considered++;
    if (/^[^\p{L}\p{N}]*\p{Lu}/u.test(token)) capitalised++;
  }
  return considered > 0 && capitalised / considered > 0.6;
}

export function validateTitle(raw: string, ctx: ValidationContext): ValidationResult {
  const text = stripFence(raw.trim()).trim();
  const obj = extractJsonObject(text);

  let candidate: string;
  if (obj) {
    if (obj.title === null) {
      const reason = typeof obj.reason === "string" ? obj.reason.trim() : "";
      return { ok: false, declined: true, reason: reason || "no reason given" };
    }
    if (typeof obj.title !== "string") {
      return fail('The JSON object has no "title" string. Use {"title": "..."}.');
    }
    candidate = obj.title;
  } else if (text !== "" && !/[\r\n]/.test(text) && !/[{}]/.test(text)) {
    candidate = text;
  } else if (text === "") {
    return fail("The answer was empty.");
  } else {
    return fail('The answer was not a single JSON object. Reply with {"title": "..."} only.');
  }

  if (/[\r\n]/.test(candidate.trim())) return fail("The title contains a line break.");

  const title = keepPartNumber(
    capitaliseFirst(stripLabelOpener(normaliseTitle(candidate))),
    ctx.originalTitle,
  );
  if (title === "") return fail("The title is empty.");
  if (title.length > MAX_TITLE_CHARS) {
    return fail(`The title is ${title.length} characters; it must be at most ${MAX_TITLE_CHARS}.`);
  }
  if (title.split(" ").length < 2 && !UNSPACED_SCRIPTS.test(title)) {
    return fail("The title is a single word; say what the video is in a short phrase.");
  }
  if (PICTOGRAPHIC.test(title.replaceAll("\u00B0", ""))) {
    return fail("The title contains an emoji or decorative symbol; use plain letters and digits.");
  }
  if (title.endsWith("!")) return fail("The title ends with an exclamation mark.");

  const originalCaps = new Set(letterTokens(ctx.originalTitle).filter(isAllCapsWord));
  const shouted = letterTokens(title).find((w) => isAllCapsWord(w) && !originalCaps.has(w));
  if (shouted) {
    return fail(
      `The title has an ALL CAPS word (${shouted}); write it in lower case or normal case.`,
    );
  }

  if (looksLikeTitleCase(title)) {
    return fail(
      "The title looks like Title Case. Use sentence case: only the first word, proper nouns, " +
        "acronyms and the word after a colon or separator start with a capital letter.",
    );
  }

  for (const [re, label] of BAIT_PHRASES) {
    if (re.test(title)) return fail(`The title contains the clickbait phrase "${label}".`);
  }

  if (SPONSOR_MENTION.test(title)) {
    return fail(
      "The title mentions a sponsor or an advertisement inside the video. Leave it out and " +
        "describe only the video itself.",
    );
  }

  return { ok: true, title };
}

function fail(problem: string): ValidationResult {
  return { ok: false, declined: false, problem };
}
