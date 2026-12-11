import { describe, it, expect } from "vitest";

import { connectPage, esc, privacyPage, resultPage } from "../../../src/precompute/pages.ts";

const LINKS = [
  "/privacy",
  "https://www.youtube.com/t/terms",
  "https://policies.google.com/privacy",
  "https://myaccount.google.com/permissions",
];

describe("esc", () => {
  it("escapes the five html characters", () => {
    expect(esc(`<a href="x" t='y'>&</a>`)).toBe(
      "&lt;a href=&quot;x&quot; t=&#39;y&#39;&gt;&amp;&lt;/a&gt;",
    );
  });
});

describe("connectPage", () => {
  it("has the import form, token field and required footer links", () => {
    const page = connectPage({ googleEnabled: false, publicMode: false });
    expect(page).toContain('action="/connect/import"');
    expect(page).toContain('name="token"');
    expect(page).toContain('name="text"');
    expect(page).not.toContain("/connect/google/start");
    for (const link of LINKS) expect(page).toContain(`href="${link}"`);
    expect(page).toContain("prefers-color-scheme");
    expect(page).not.toMatch(/<script|src=|https?:\/\/[^"' <]*\.(css|js)/);
  });

  it("hides the token field in public mode", () => {
    expect(connectPage({ googleEnabled: false, publicMode: true })).not.toContain('name="token"');
  });

  it("shows the Google forms and the plain-language note when enabled", () => {
    const page = connectPage({ googleEnabled: true, publicMode: false });
    expect(page).toContain('action="/connect/google/start"');
    expect(page).toContain('action="/connect/google/disconnect"');
    expect(page).toContain('name="code"');
    expect(page).toContain("read-only access");
    expect(page).toContain("refresh token");
    expect(page).toContain("once a day");
    expect(page).toContain("not linked to you");
  });

  it("escapes the notice", () => {
    const page = connectPage({
      googleEnabled: false,
      publicMode: true,
      notice: "<script>x</script>",
    });
    expect(page).toContain("&lt;script&gt;x&lt;/script&gt;");
    expect(page).not.toContain("<script>x");
  });
});

describe("resultPage", () => {
  it("escapes title, lines and manage code, and shows the code with a warning", () => {
    const page = resultPage({ title: "<b>T</b>", lines: ["a & b", "<i>"], manageCode: "<code>" });
    expect(page).toContain("&lt;b&gt;T&lt;/b&gt;");
    expect(page).toContain("a &amp; b");
    expect(page).toContain("&lt;i&gt;");
    expect(page).toContain("&lt;code&gt;");
    expect(page).toContain("save this to disconnect later");
    expect(page).not.toContain("<b>T");
  });

  it("omits the manage code block when absent", () => {
    expect(resultPage({ title: "t", lines: [] })).not.toContain("manage code");
  });
});

describe("privacyPage", () => {
  it("covers storage, Google handling, links and the contact", () => {
    const page = privacyPage("https://example.test/repo?a=1&b=2");
    for (const link of LINKS) expect(page).toContain(`href="${link}"`);
    expect(page).toContain("YouTube API Services");
    expect(page).toContain("30 days");
    expect(page).toContain("revoked at Google");
    expect(page).toContain("no name, no email, no account id");
    expect(page).toContain("https://example.test/repo?a=1&amp;b=2");
  });
});
