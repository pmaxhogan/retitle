import { describe, it, expect } from "vitest";

import { parseFeed } from "../../../src/precompute/atom.ts";

const CH = "UCabcdefghijklmnopqrstuv";
const CH2 = "UC_-0123456789abcdefghij";

function entry(videoId: string, extra = "", channel = CH): string {
  return `<entry>
    <id>yt:video:${videoId}</id>
    <yt:videoId>${videoId}</yt:videoId>
    <yt:channelId>${channel}</yt:channelId>
    <title>Title ${videoId}</title>
    <link rel="alternate" href="http://www.youtube.com/watch?v=${videoId}"/>
    <author><name>Channel title</name><uri>http://www.youtube.com/channel/${channel}</uri></author>
    <published>2015-03-06T21:40:57+00:00</published>
    <updated>2015-03-09T19:05:24.552394234+00:00</updated>${extra}
  </entry>`;
}

function feed(...entries: string[]): string {
  return `<?xml version='1.0' encoding='UTF-8'?>
<feed xmlns:yt="http://www.youtube.com/xml/schemas/2015" xmlns="http://www.w3.org/2005/Atom">
  <link rel="hub" href="https://pubsubhubbub.appspot.com"/>
  <link rel="self" href="https://www.youtube.com/xml/feeds/videos.xml?channel_id=${CH}"/>
  <title>YouTube video feed</title>
  <updated>2015-04-01T19:05:24.552394234+00:00</updated>
  ${entries.join("\n")}
</feed>`;
}

describe("parseFeed", () => {
  it("parses a push body with one entry", () => {
    const out = parseFeed(feed(entry("dQw4w9WgXcQ")));
    expect(out).toEqual([
      {
        videoId: "dQw4w9WgXcQ",
        channelId: CH,
        published: Date.UTC(2015, 2, 6, 21, 40, 57),
        updated: Date.UTC(2015, 2, 9, 19, 5, 24, 552),
        title: "Title dQw4w9WgXcQ",
        isShort: false,
      },
    ]);
  });

  it("marks an entry that links to the video's Shorts page", () => {
    const short = entry("aaaaaaaaaaa").replace(
      "http://www.youtube.com/watch?v=aaaaaaaaaaa",
      "https://www.youtube.com/shorts/aaaaaaaaaaa",
    );
    // A link to some other Short, or a link element that never closes, marks nothing.
    const other = entry(
      "bbbbbbbbbbb",
      '<link rel="related" href="https://www.youtube.com/shorts/ccccccccccc"/>',
    );
    const open = entry(
      "ddddddddddd",
      '<link rel="x" href="https://www.youtube.com/shorts/ddddddddddd"',
    );
    const out = parseFeed(feed(short, other, entry("ccccccccccc"), open));
    expect(out.map((e) => [e.videoId, e.isShort])).toEqual([
      ["aaaaaaaaaaa", true],
      ["bbbbbbbbbbb", false],
      ["ccccccccccc", false],
      ["ddddddddddd", false],
    ]);
  });

  it("parses a feed with several entries in order", () => {
    const out = parseFeed(
      feed(entry("aaaaaaaaaaa"), entry("bbbbbbbbbbb", "", CH2), entry("ccccccccccc")),
    );
    expect(out.map((e) => e.videoId)).toEqual(["aaaaaaaaaaa", "bbbbbbbbbbb", "ccccccccccc"]);
    expect(out[1]?.channelId).toBe(CH2);
  });

  it("ignores deleted-entry elements", () => {
    const xml = `<feed xmlns:at="http://purl.org/atompub/tombstones/1.0">
      <at:deleted-entry ref="yt:video:dQw4w9WgXcQ" when="2015-04-01T19:05:24+00:00">
        <link href="https://www.youtube.com/watch?v=dQw4w9WgXcQ"/>
        <at:by><name>Someone</name></at:by>
      </at:deleted-entry></feed>`;
    expect(parseFeed(xml)).toEqual([]);
  });

  it("decodes the five entities and numeric references in titles", () => {
    const title = "A &amp; B &lt;c&gt; &quot;d&quot; &apos;e&apos; &#65;&#x42; &#x1F600; &AMP;";
    const xml = feed(entry("dQw4w9WgXcQ").replace(/<title>.*<\/title>/, `<title>${title}</title>`));
    expect(parseFeed(xml)[0]?.title).toBe("A & B <c> \"d\" 'e' AB \u{1F600} &");
  });

  it("leaves unknown or invalid references alone", () => {
    const xml = feed(
      entry("dQw4w9WgXcQ").replace(
        /<title>.*<\/title>/,
        "<title>&nbsp; &#xD800; &#1114112; &#99999999999; &#x;</title>",
      ),
    );
    expect(parseFeed(xml)[0]?.title).toBe("&nbsp; &#xD800; &#1114112; &#99999999999; &#x;");
  });

  it("keeps CDATA titles verbatim", () => {
    const xml = feed(
      entry("dQw4w9WgXcQ").replace(/<title>.*<\/title>/, "<title><![CDATA[a &amp; <b>]]></title>"),
    );
    expect(parseFeed(xml)[0]?.title).toBe("a &amp; <b>");
  });

  it("skips entries with a bad video id", () => {
    const out = parseFeed(feed(entry("short"), entry("waytoolongvideoid"), entry("okokokokokk")));
    expect(out.map((e) => e.videoId)).toEqual(["okokokokokk"]);
  });

  it("nulls an invalid channel id and unparsable times", () => {
    const xml = feed(
      entry("dQw4w9WgXcQ", "", "notachannel")
        .replace("2015-03-06T21:40:57+00:00", "yesterday")
        .replace(/<updated>.*<\/updated>/, ""),
    );
    const [e] = parseFeed(xml);
    expect(e?.channelId).toBeNull();
    expect(e?.published).toBeNull();
    expect(e?.updated).toBeNull();
  });

  it("returns null title when the element is missing", () => {
    const xml = feed(entry("dQw4w9WgXcQ").replace(/<title>.*<\/title>/, ""));
    expect(parseFeed(xml)[0]?.title).toBeNull();
  });

  it("handles an entry element with attributes", () => {
    const xml = feed(entry("dQw4w9WgXcQ").replace("<entry>", '<entry xml:lang="en">'));
    expect(parseFeed(xml)).toHaveLength(1);
  });

  it("never throws on malformed input", () => {
    expect(parseFeed("")).toEqual([]);
    expect(parseFeed("not xml at all")).toEqual([]);
    expect(parseFeed("<entry><yt:videoId>dQw4w9WgXcQ")).toEqual([]);
    expect(parseFeed("<feed><entry></entry></feed>")).toEqual([]);
    expect(parseFeed(undefined as unknown as string)).toEqual([]);
  });

  it("caps entries at 50", () => {
    const many = Array.from({ length: 60 }, (_, i) => entry(`v${String(i).padStart(10, "0")}`));
    expect(parseFeed(feed(...many))).toHaveLength(50);
  });

  it("returns nothing for input over 512 KB", () => {
    const big = feed(entry("dQw4w9WgXcQ")) + " ".repeat(512 * 1024);
    expect(parseFeed(big)).toEqual([]);
  });

  it("parses 100k unclosed entry tags in linear time", () => {
    const started = performance.now();
    expect(parseFeed("<entry>".repeat(100_000))).toEqual([]);
    expect(parseFeed("<entry><yt:videoId>".repeat(25_000))).toEqual([]);
    expect(performance.now() - started).toBeLessThan(200);
  });

  it("ignores look-alike tags and an unterminated start tag", () => {
    expect(parseFeed("<entry-x>a</entry>")).toEqual([]);
    expect(parseFeed("<entry")).toEqual([]);
    expect(parseFeed("<entry foo")).toEqual([]);
    const lookalike = feed(entry("dQw4w9WgXcQ").replace("<title>", "<titlex>nope</titlex><title>"));
    expect(parseFeed(lookalike)[0]?.title).toBe("Title dQw4w9WgXcQ");
  });
});
