import { describe, expect, it } from "vitest";

import {
  capitaliseFirst,
  normaliseTitle,
  keepPartNumber,
  stripLabelOpener,
  validateTitle,
} from "../../../src/llm/validate.ts";

const RU =
  "\u041A\u0430\u043A \u0440\u0430\u0431\u043E\u0442\u0430\u0435\u0442 \u0434\u0432\u0438\u0433\u0430\u0442\u0435\u043B\u044C";
const JA = "\u91CF\u5B50\u8A08\u7B97\u306E\u57FA\u790E";
const wrap = (title: string) => JSON.stringify({ title });

function ok(raw: string, originalTitle = "") {
  const r = validateTitle(raw, { originalTitle });
  if (!r.ok) throw new Error(`expected ok, got ${JSON.stringify(r)}`);
  return r.title;
}

function problem(raw: string, originalTitle = "") {
  const r = validateTitle(raw, { originalTitle });
  if (r.ok || r.declined) throw new Error(`expected a problem, got ${JSON.stringify(r)}`);
  return r.problem;
}

describe("accepted answers", () => {
  it.each([
    [
      "sentence case English",
      wrap("Building a working steam engine from scrap metal"),
      "Building a working steam engine from scrap metal",
    ],
    ["Cyrillic title", wrap(RU), RU],
    ["CJK title without spaces", wrap(JA), JA],
    ["fenced json", "```json\n" + wrap("Why the sky is blue") + "\n```", "Why the sky is blue"],
    [
      "fence without language",
      "```\n" + wrap("Why the sky is blue") + "\n```",
      "Why the sky is blue",
    ],
    [
      "prose around json",
      `Sure! Here you go: ${wrap("Why the sky is blue")} Hope that helps.`,
      "Why the sky is blue",
    ],
    ["plain line", "Why the sky is blue\n", "Why the sky is blue"],
    [
      "series format",
      wrap("Why the sky is blue | Physics Basics E4"),
      "Why the sky is blue | Physics Basics E4",
    ],
    [
      "segment after colon",
      wrap("Part 2: The engine block and the crankshaft"),
      "Part 2: The engine block and the crankshaft",
    ],
    ["short acronyms", wrap("Using the USB hub on an old PC"), "Using the USB hub on an old PC"],
    [
      "four capitalised words are not flagged",
      wrap("Building A Steam Engine"),
      "Building A Steam Engine",
    ],
    ["open question", wrap("Who owns the moon?"), "Who owns the moon?"],
    [
      "degree sign",
      wrap("Heating water to 90\u00B0C in a kettle"),
      "Heating water to 90\u00B0C in a kettle",
    ],
  ])("%s", (_name, raw, title) => {
    expect(ok(raw)).toBe(title);
  });

  it("allows a long caps word that the original title also writes in capitals", () => {
    expect(ok(wrap("NASA tests the SLS rocket engine"), "NASA SLS test (full)")).toBe(
      "NASA tests the SLS rocket engine",
    );
    expect(ok(wrap("A LEGO set built from the transcript"), "LEGO SPEEDBUILD")).toContain("LEGO");
  });
});

describe("normalisation", () => {
  it.each([
    ["trim and collapse whitespace", wrap("  Building   the \t engine  "), "Building the engine"],
    ["straight double quotes", wrap('"Building the engine"'), "Building the engine"],
    ["straight single quotes", wrap("'Building the engine'"), "Building the engine"],
    ["typographic quotes", wrap("\u201CBuilding the engine\u201D"), "Building the engine"],
    [
      "keeps inner quotes",
      wrap('The "big" engine and the "small" one'),
      'The "big" engine and the "small" one',
    ],
    ["keeps mismatched quote pair", wrap('"Quoted" and "again"'), '"Quoted" and "again"'],
    ["trailing period", wrap("Building the engine."), "Building the engine"],
    ["dotted acronym keeps its period", wrap("Moving to the U.S."), "Moving to the U.S."],
    ["ellipsis keeps its dots", wrap("Building the engine\u2026"), "Building the engine..."],
    [
      "dashes",
      wrap("The engine \u2014 a build log, 2019\u20132020"),
      "The engine - a build log, 2019-2020",
    ],
    [
      "apostrophe",
      wrap("Why it\u2019s hard to build an engine"),
      "Why it's hard to build an engine",
    ],
    [
      "dearrow markers",
      wrap("Building a GTA >V mod and an >iPhone case"),
      "Building a GTA V mod and an iPhone case",
    ],
  ])("%s", (_name, raw, expected) => {
    expect(ok(raw)).toBe(expected);
  });

  it("does not remove a greater-than sign that is not a marker", () => {
    expect(normaliseTitle("Is 5 > 3 true in this video")).toBe("Is 5 > 3 true in this video");
  });

  it("does not change letter case", () => {
    expect(normaliseTitle("a Mixed CASE title")).toBe("a Mixed CASE title");
  });
});

describe("first-word capital", () => {
  it("capitalises a lower-case first word", () => {
    expect(capitaliseFirst("building a neural network")).toBe("Building a neural network");
    expect(capitaliseFirst("(part 2) more of the same")).toBe("(Part 2) more of the same");
  });

  it("leaves brand capitals, digits and capitals alone", () => {
    expect(capitaliseFirst("iPhone 17 battery test")).toBe("iPhone 17 battery test");
    expect(capitaliseFirst("2021 Honda Ridgeline review")).toBe("2021 Honda Ridgeline review");
    expect(capitaliseFirst("Already fine")).toBe("Already fine");
    expect(capitaliseFirst("")).toBe("");
  });
});

describe("declines", () => {
  it("returns the reason", () => {
    expect(
      validateTitle('{"title": null, "reason": "only song lyrics"}', { originalTitle: "" }),
    ).toEqual({
      ok: false,
      declined: true,
      reason: "only song lyrics",
    });
  });

  it("works inside a fence and without a reason", () => {
    expect(validateTitle('```json\n{"title": null}\n```', { originalTitle: "" })).toEqual({
      ok: false,
      declined: true,
      reason: "no reason given",
    });
  });
});

describe("sentence case with many names", () => {
  it.each([
    "Comparing Mont Blanc Legend Spirit and Rasasi Hawas Ice fragrances",
    "Reviewing the Sony Alpha Seven Mark Five against the Canon Eos camera",
    "Workshop day: Mont Blanc Legend Spirit and Rasasi Hawas Ice compared",
  ])("accepts %s", (title) => {
    expect(validateTitle(wrap(title), { originalTitle: "" })).toEqual({ ok: true, title });
  });

  it.each([
    // Every word after the first is a name here, which cannot be told from Title Case.
    "Comparing Mont Blanc Legend Spirit and Rasasi Hawas Ice",
    // A long preposition in lower case is how some Title Case styles write it.
    "A Guide To Walking between The Raindrops Without An Umbrella",
    // Short plain words do not count: Title Case styles leave many of them in lower case.
    "How To Build a Steam Engine From Scrap Metal",
  ])("still refuses %s", (title) => {
    expect(validateTitle(wrap(title), { originalTitle: "" })).toMatchObject({
      ok: false,
      declined: false,
      problem: expect.stringMatching(/Title Case/),
    });
  });
});

describe("a sponsor inside the video", () => {
  it.each([
    "Two people pretend to rescue an alien from a bathroom hole, with a sponsor read for Stitch",
    "Testing a robot vacuum on thick carpet, plus a sponsored segment",
    "Repairing a cracked phone screen at home, sponsored by a VPN company",
    "Morning news roundup with an ad read in the middle",
    "Building a desk from oak, brought to you by a tool maker",
    "Cooking ramen from scratch and a promo code for knives",
  ])("refuses %s", (title) => {
    expect(validateTitle(wrap(title), { originalTitle: "" })).toEqual({
      ok: false,
      declined: false,
      problem: expect.stringMatching(/mentions a sponsor or an advertisement/),
    });
  });

  it.each([
    "How YouTube sponsorships work for small channels",
    "Why sponsors are leaving a football league",
    "Reading the first chapter of a novel aloud",
    "Adding a message queue to a small web service",
  ])("accepts %s, which is about the thing itself", (title) => {
    expect(validateTitle(wrap(title), { originalTitle: "" })).toEqual({ ok: true, title });
  });
});

describe("a label opener", () => {
  it.each([
    [
      "Commentary on Microsoft's AI control warning, OpenAI researcher's warning, and AI hiring effects",
      "Microsoft's AI control warning, OpenAI researcher's warning, and AI hiring effects",
    ],
    ["A discussion of the new city budget", "The new city budget"],
    ["Some thoughts on the iPhone camera", "The iPhone camera"],
    ["Thoughts about iPhone cameras in low light", "iPhone cameras in low light"],
    ["A quick look at three budget laptops", "Three budget laptops"],
    ["An overview of how vaccines are tested", "How vaccines are tested"],
    ["A video about restoring a rusty bicycle", "Restoring a rusty bicycle"],
    ["Talking about rent prices in large cities", "Rent prices in large cities"],
    ["Discussing a court ruling on school funding", "A court ruling on school funding"],
    ["commentary about a chess match | Club night E3", "A chess match | Club night E3"],
  ])("cuts %s down to its subject", (written, title) => {
    expect(validateTitle(wrap(written), { originalTitle: "" })).toEqual({ ok: true, title });
  });

  it.each([
    // One word would be left: not a title.
    "Thoughts on minimalism",
    // These say something about the video.
    "Review of a mid-range mirrorless camera",
    "Summary of a three-hour city council meeting",
    "Comparing three phones released in 2026",
    // An imperative, not a label.
    "Look at how a lock is picked",
    "Why commentary on sports changed in the 1990s",
  ])("leaves %s as written", (title) => {
    expect(validateTitle(wrap(title), { originalTitle: "" })).toEqual({ ok: true, title });
  });

  it("is applied once, not again to what is left", () => {
    expect(stripLabelOpener("Thoughts on a discussion of city budgets")).toBe(
      "a discussion of city budgets",
    );
  });
});

describe("rejected answers", () => {
  it.each([
    ["Title Case", wrap("How To Build A Steam Engine From Scrap Metal"), /Title Case/],
    [
      "Title Case after a colon",
      wrap("Workshop day: Building A Steam Engine From Scrap Metal"),
      /Title Case/,
    ],
    ["shouting", wrap("Building a HUGE steam engine"), /ALL CAPS word \(HUGE\)/],
    ["long acronym absent from the original", wrap("Connecting the HDMI cable"), /HDMI/],
    [
      "long acronym with a different original",
      wrap("Connecting the HDMI cable"),
      /HDMI/,
      "Cables explained",
    ],
    ["emoji", wrap("Building a steam engine \u{1F680}"), /emoji/],
    ["variation selector", wrap("Building a steam engine \u2764\uFE0F today"), /emoji/],
    ["decorative symbol", wrap("Building a steam engine \u2605 today"), /emoji or decorative/],
    ["trailing exclamation mark", wrap("Building a steam engine!"), /exclamation/],
    ["too long", wrap("a ".repeat(60).trim()), /characters/],
    ["single word", wrap("Engines"), /single word/],
    ["empty title", wrap("  "), /empty/],
    ["line break", wrap("Building a steam\nengine"), /line break/],
    ["title is not a string", '{"title": 42}', /"title" string/],
    ["no title key", '{"name": "x"}', /"title" string/],
    ["broken json", '{"title": "Building a', /single JSON object/],
    ["multi-line prose", "Here is a title:\nBuilding an engine", /single JSON object/],
    ["empty answer", "   ", /empty/],
    ["only a fence", "```json\n```", /empty/],
    ["bait: you won't believe", wrap("What this engine did, you won't believe"), /won't believe/],
    ["bait: shocking", wrap("The shocking truth about steam engines"), /shocking/],
    ["bait: insane", wrap("An insane steam engine build"), /insane/],
    ["bait: mind-blowing", wrap("A mind-blowing steam engine"), /mind-blowing/],
    ["bait: mind blowing", wrap("A mind blowing steam engine"), /mind-blowing/],
    ["bait: gone wrong", wrap("Building an engine gone wrong"), /gone wrong/],
    ["bait: must see", wrap("A must-see steam engine"), /must see/],
    ["bait: this is why", wrap("This is why engines fail"), /this is why/],
    ["bait: what happens next", wrap("We built it and what happens next"), /what happens next/],
  ] as Array<[string, string, RegExp, string?]>)("%s", (_name, raw, pattern, original) => {
    expect(problem(raw, original ?? "")).toMatch(pattern);
  });

  it("states the length it saw", () => {
    const long = "word ".repeat(30).trim();
    expect(problem(wrap(long))).toContain(`${long.length} characters`);
  });

  it("accepts exactly 100 characters", () => {
    const hundred = `X${"x".repeat(48)} ${"y".repeat(50)}`;
    expect(hundred).toHaveLength(100);
    expect(ok(wrap(hundred))).toBe(hundred);
  });

  it("does not flag a word that merely contains a bait stem", () => {
    expect(ok(wrap("Insanely detailed model of a steam engine"))).toContain("Insanely");
  });
});

describe("a part number in the original title", () => {
  it.each([
    [
      "Touring a home office desk setup",
      "My Desk Setup Tour - Part 2",
      "Touring a home office desk setup, part 2",
    ],
    [
      "Touring a home office desk setup",
      "DESK SETUP TOUR PT. 3",
      "Touring a home office desk setup, part 3",
    ],
    ["Rebuilding a boat engine", "Boat rebuild (Episode 14)", "Rebuilding a boat engine, part 14"],
    ["Rebuilding a boat engine", "Boat rebuild Ep.07", "Rebuilding a boat engine, part 7"],
    ["Rebuilding a boat engine", "Boat rebuild ep #5", "Rebuilding a boat engine, part 5"],
    ["Why does the engine stall?", "Engine trouble part 2", "Why does the engine stall? (part 2)"],
  ])("adds it to %j from %j", (title, original, expected) => {
    expect(keepPartNumber(title, original)).toBe(expected);
    expect(ok(wrap(title), original)).toBe(expected);
  });

  it.each([
    // The title already shows the number, or already names a part.
    ["Rebuilding a boat engine | Boat rebuild E14", "Boat rebuild (Episode 14)"],
    ["Rebuilding a boat engine, part 2", "Boat rebuild part 2"],
    ["Rebuilding a boat engine, part two", "Boat rebuild part 2"],
    ["The 2 engines of a boat rebuild", "Boat rebuild part 2"],
    // No spelled-out marker: a bare number may belong to a name.
    ["Reviewing a role-playing game", "Fallout 4 review"],
    ["Ranking quotes in a tier list", "Quote Tier List 2"],
    ["Touring an apartment", "Apartment 2 tour"],
    ["A new record of five songs", "New EP 2026 out now"],
    ["Touring a home office desk setup", ""],
  ])("leaves %j alone for the original %j", (title, original) => {
    expect(keepPartNumber(title, original)).toBe(title);
  });

  it("leaves the number out when the title would get too long", () => {
    const long = "A " + "very ".repeat(18) + "long title";
    expect(long.length).toBeGreaterThan(92);
    expect(keepPartNumber(long, "Something part 2")).toBe(long);
  });
});
