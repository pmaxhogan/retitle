import { describe, expect, it } from "vitest";

import { parseVideoRef } from "../../../src/util/video-ref.ts";

const ID = "dQw4w9WgXcQ";

describe("parseVideoRef", () => {
  it("takes a bare 11-character id, with surrounding whitespace ignored", () => {
    expect(parseVideoRef(ID)).toBe(ID);
    expect(parseVideoRef(`  ${ID}\n`)).toBe(ID);
    expect(parseVideoRef("a_b-c_d-e_f")).toBe("a_b-c_d-e_f");
  });

  it.each([
    [`https://www.youtube.com/watch?v=${ID}`],
    [`https://youtube.com/watch?v=${ID}`],
    [`https://m.youtube.com/watch?v=${ID}`],
    [`https://music.youtube.com/watch?v=${ID}`],
    [`https://www.youtube-nocookie.com/embed/${ID}`],
    [`https://youtube-nocookie.com/embed/${ID}`],
    [`https://youtu.be/${ID}`],
    [`https://www.youtube.com/shorts/${ID}`],
    [`https://www.youtube.com/embed/${ID}`],
    [`https://www.youtube.com/live/${ID}`],
    [`https://www.youtube.com/v/${ID}`],
    [`http://www.youtube.com/watch?v=${ID}`],
    [`HTTPS://WWW.YOUTUBE.COM/watch?v=${ID}`],
  ])("reads the id from %s", (link) => {
    expect(parseVideoRef(link)).toBe(ID);
  });

  it("accepts a link with no scheme", () => {
    expect(parseVideoRef(`youtube.com/watch?v=${ID}`)).toBe(ID);
    expect(parseVideoRef(`www.youtube.com/shorts/${ID}`)).toBe(ID);
    expect(parseVideoRef(`youtu.be/${ID}`)).toBe(ID);
    expect(parseVideoRef(`m.youtube.com/watch?v=${ID}`)).toBe(ID);
  });

  it("ignores extra query parameters, in any order, and a fragment", () => {
    expect(parseVideoRef(`https://www.youtube.com/watch?list=PLabc&v=${ID}&t=42s`)).toBe(ID);
    expect(parseVideoRef(`https://www.youtube.com/watch?v=${ID}&feature=share#t=1`)).toBe(ID);
    expect(parseVideoRef(`https://youtu.be/${ID}?si=abcdef&t=10`)).toBe(ID);
    expect(parseVideoRef(`https://www.youtube.com/shorts/${ID}?feature=share`)).toBe(ID);
    expect(parseVideoRef(`https://www.youtube.com/live/${ID}?si=x`)).toBe(ID);
  });

  it("ignores a trailing slash after the id", () => {
    expect(parseVideoRef(`https://youtu.be/${ID}/`)).toBe(ID);
    expect(parseVideoRef(`https://www.youtube.com/embed/${ID}/`)).toBe(ID);
  });

  it("refuses other hosts, including look-alikes", () => {
    expect(parseVideoRef(`https://vimeo.com/watch?v=${ID}`)).toBeNull();
    expect(parseVideoRef(`https://example.com/watch?v=${ID}`)).toBeNull();
    expect(parseVideoRef(`https://notyoutube.com/watch?v=${ID}`)).toBeNull();
    expect(parseVideoRef(`https://youtube.com.evil.test/watch?v=${ID}`)).toBeNull();
    expect(parseVideoRef(`https://evil.test/youtube.com/watch?v=${ID}`)).toBeNull();
    expect(parseVideoRef(`https://youtu.be.evil.test/${ID}`)).toBeNull();
    expect(parseVideoRef(`https://user@evil.test/?v=${ID}`)).toBeNull();
    expect(parseVideoRef(`https://studio.youtube.com/watch?v=${ID}`)).toBeNull();
  });

  it("refuses ids of the wrong length or alphabet", () => {
    expect(parseVideoRef("dQw4w9WgXc")).toBeNull();
    expect(parseVideoRef("dQw4w9WgXcQQ")).toBeNull();
    expect(parseVideoRef("dQw4w9WgXc!")).toBeNull();
    expect(parseVideoRef(`https://www.youtube.com/watch?v=${ID}x`)).toBeNull();
    expect(parseVideoRef(`https://www.youtube.com/watch?v=${ID.slice(1)}`)).toBeNull();
    expect(parseVideoRef(`https://youtu.be/${ID.slice(1)}`)).toBeNull();
    expect(parseVideoRef(`https://www.youtube.com/shorts/${ID}extra`)).toBeNull();
  });

  it("refuses a link with no id in it", () => {
    expect(parseVideoRef("https://www.youtube.com/")).toBeNull();
    expect(parseVideoRef("https://www.youtube.com/watch")).toBeNull();
    expect(parseVideoRef("https://www.youtube.com/watch?v=")).toBeNull();
    expect(parseVideoRef("https://www.youtube.com/@somechannel")).toBeNull();
    expect(parseVideoRef("https://www.youtube.com/playlist?list=PLabcdefghijk")).toBeNull();
    expect(parseVideoRef("https://youtu.be/")).toBeNull();
    expect(parseVideoRef("")).toBeNull();
    expect(parseVideoRef("   ")).toBeNull();
  });

  it("refuses anything that is not a string", () => {
    for (const value of [undefined, null, 42, true, {}, [], [ID], { toString: () => ID }]) {
      expect(parseVideoRef(value)).toBeNull();
    }
  });

  it("refuses a string over 500 characters, even with a good id in it", () => {
    const long = `https://www.youtube.com/watch?v=${ID}&x=${"a".repeat(500)}`;
    expect(long.length).toBeGreaterThan(500);
    expect(parseVideoRef(long)).toBeNull();
    const edge = `https://www.youtube.com/watch?v=${ID}&x=`;
    expect(parseVideoRef(edge + "a".repeat(500 - edge.length))).toBe(ID);
    expect(parseVideoRef(edge + "a".repeat(501 - edge.length))).toBeNull();
  });

  it("refuses other schemes and things that only look like links", () => {
    expect(parseVideoRef(`javascript:alert(1)//youtube.com/watch?v=${ID}`)).toBeNull();
    expect(parseVideoRef(`javascript:alert("${ID}")`)).toBeNull();
    expect(parseVideoRef(`data:text/html,youtube.com/watch?v=${ID}`)).toBeNull();
    expect(parseVideoRef(`file:///etc/passwd?v=${ID}`)).toBeNull();
    expect(parseVideoRef(`ftp://www.youtube.com/watch?v=${ID}`)).toBeNull();
    expect(parseVideoRef("not a link at all")).toBeNull();
    expect(parseVideoRef(`https://`)).toBeNull();
    expect(parseVideoRef(`https://www.youtube.com:bad/watch?v=${ID}`)).toBeNull();
  });
});
