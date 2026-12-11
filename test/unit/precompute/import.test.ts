import { describe, it, expect } from "vitest";

import { parseChannelList } from "../../../src/precompute/import.ts";

const A = "UCaaaaaaaaaaaaaaaaaaaaaa";
const B = "UCbbbbbbbbbbbbbbbbbbbbbb";
const C = "UCcccccccccccccccccccccc";
const D = "UCdddddddddddddddddddddd";
const E = "UC_-eeeeeeeeeeeeeeeeeeee";

describe("parseChannelList", () => {
  it("accepts bare ids one per line and comma separated", () => {
    expect(parseChannelList(`${A}\n${B}, ${C}`).channelIds).toEqual([A, B, C]);
  });

  it("accepts channel and feed URLs", () => {
    const text = `https://www.youtube.com/channel/${A}\nhttps://www.youtube.com/feeds/videos.xml?channel_id=${B}`;
    expect(parseChannelList(text).channelIds).toEqual([A, B]);
  });

  it("accepts OPML", () => {
    const opml = `<?xml version="1.0"?><opml version="1.1"><body><outline text="Subscriptions" title="Subscriptions">
      <outline text="One" title="One" type="rss" xmlUrl="https://www.youtube.com/feeds/videos.xml?channel_id=${A}"/>
      <outline text="Two" title="Two" type="rss" xmlUrl="https://www.youtube.com/feeds/videos.xml?channel_id=${E}"/>
    </outline></body></opml>`;
    expect(parseChannelList(opml).channelIds).toEqual([A, E]);
  });

  it("accepts a Takeout subscriptions.csv", () => {
    const csv = `Channel Id,Channel Url,Channel Title\n${A},http://www.youtube.com/channel/${A},"Some, Channel"\n${B},http://www.youtube.com/channel/${B},Other\n`;
    expect(parseChannelList(csv).channelIds).toEqual([A, B]);
  });

  it("handles every kind mixed in one input, deduped in first-seen order", () => {
    const text = [
      B,
      `Channel Id,Channel Url,Channel Title`,
      `${A},http://www.youtube.com/channel/${A},T`,
      `xmlUrl="https://www.youtube.com/feeds/videos.xml?channel_id=${B}"`,
      `https://www.youtube.com/channel/${C}`,
      `https://www.youtube.com/feeds/videos.xml?channel_id=${D}`,
    ].join("\n");
    expect(parseChannelList(text).channelIds).toEqual([B, A, C, D]);
  });

  it("does not match ids glued to longer tokens", () => {
    expect(parseChannelList(`x${A} ${B}y UC123 ${C}extra`).channelIds).toEqual([]);
  });

  it("lists handles and legacy URLs as unresolved, deduped", () => {
    const text = `@SomeHandle\nhttps://www.youtube.com/@SomeHandle/videos\nhttps://www.youtube.com/c/OldName\nhttps://youtube.com/user/legacy?x=1\nhttps://www.youtube.com/C/OldName/\n@other.handle`;
    expect(parseChannelList(text)).toEqual({
      channelIds: [],
      unresolved: ["@SomeHandle", "/c/OldName", "/user/legacy", "@other.handle"],
    });
  });

  it("ignores email addresses", () => {
    expect(parseChannelList("me@example.com").unresolved).toEqual([]);
  });

  it("caps unresolved at 50 entries of at most 100 chars", () => {
    const handles = Array.from({ length: 80 }, (_, i) => `@handle${i}`).join("\n");
    expect(parseChannelList(handles).unresolved).toHaveLength(50);
    const long = `@${"a".repeat(150)}`;
    const out = parseChannelList(long).unresolved;
    expect(out).toHaveLength(1);
    expect(out[0]?.length).toBeLessThanOrEqual(100);
  });

  it("caps channel ids at 5000", () => {
    const ids = Array.from({ length: 5100 }, (_, i) => `UC${String(i).padStart(22, "0")}`);
    expect(parseChannelList(ids.join("\n")).channelIds).toHaveLength(5000);
  });

  it("only reads the first 2 MB", () => {
    const text = `${A}\n${" ".repeat(2 * 1024 * 1024)}\n${B}`;
    expect(parseChannelList(text).channelIds).toEqual([A]);
  });

  it("returns empty results for empty or irrelevant input", () => {
    expect(parseChannelList("")).toEqual({ channelIds: [], unresolved: [] });
    expect(parseChannelList("hello world")).toEqual({ channelIds: [], unresolved: [] });
  });
});
