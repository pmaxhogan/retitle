// Small server-rendered HTML pages: no scripts, no external assets, inline CSS.
// Every dynamic value goes through esc().

export function esc(text: string): string {
  return text
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

const CSS = `
:root{color-scheme:light dark;--bg:#fff;--fg:#1a1a1a;--muted:#555;--line:#c8c8c8;--accent:#0b57d0}
@media (prefers-color-scheme:dark){:root{--bg:#161616;--fg:#e8e8e8;--muted:#a0a0a0;--line:#444;--accent:#8ab4f8}}
body{margin:0;background:var(--bg);color:var(--fg);font:16px/1.5 system-ui,sans-serif}
main{max-width:40rem;margin:0 auto;padding:1.5rem 1rem 3rem}
h1{font-size:1.5rem}h2{font-size:1.15rem;margin-top:2rem}
a{color:var(--accent)}
form{border:1px solid var(--line);border-radius:.5rem;padding:1rem;margin:1rem 0}
label{display:block;margin:.5rem 0 .25rem}
input[type=text],input[type=password],textarea{width:100%;box-sizing:border-box;padding:.5rem;font:inherit;color:inherit;background:transparent;border:1px solid var(--line);border-radius:.25rem}
textarea{min-height:9rem}
button{margin-top:.75rem;padding:.5rem 1rem;font:inherit;cursor:pointer}
.note{color:var(--muted);font-size:.9rem}
.notice{border-left:4px solid var(--accent);padding:.25rem .75rem;margin:1rem 0}
code.code{display:block;padding:.75rem;border:1px solid var(--line);border-radius:.25rem;word-break:break-all}
footer{margin-top:3rem;font-size:.9rem;color:var(--muted)}
footer a{margin-right:1rem}
`;

const LINKS: Array<[string, string]> = [
  ["/privacy", "Privacy"],
  ["https://www.youtube.com/t/terms", "YouTube Terms of Service"],
  ["https://policies.google.com/privacy", "Google Privacy Policy"],
  ["https://myaccount.google.com/permissions", "Google account permissions"],
];

function layout(title: string, body: string): string {
  const links = LINKS.map(([href, text]) => `<a href="${esc(href)}">${esc(text)}</a>`).join(" ");
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="robots" content="noindex">
<title>${esc(title)}</title><style>${CSS}</style></head>
<body><main>
${body}
<footer>${links}</footer>
</main></body></html>
`;
}

function tokenField(publicMode: boolean): string {
  if (publicMode) return "";
  return `<label>Invite token<input type="password" name="token" autocomplete="off" required></label>`;
}

export function connectPage(o: {
  googleEnabled: boolean;
  publicMode: boolean;
  notice?: string;
}): string {
  const notice = o.notice ? `<p class="notice">${esc(o.notice)}</p>` : "";
  const google = o.googleEnabled
    ? `<h2>Connect YouTube</h2>
<form method="post" action="/connect/google/start">
<p>This asks Google for read-only access to your YouTube subscriptions. The server stores a
refresh token so it can re-read your subscriptions once a day. Your channels are merged into one
shared list that is not linked to you. You can disconnect below or in your Google account at any
time.</p>
${tokenField(o.publicMode)}
<button type="submit">Connect YouTube</button>
</form>
<h2>Disconnect</h2>
<form method="post" action="/connect/google/disconnect">
<label>Manage code<input type="text" name="code" autocomplete="off" required></label>
<button type="submit">Disconnect</button>
</form>`
    : "";
  return layout(
    "Connect your channels",
    `<h1>Connect your channels</h1>
<p>Add the channels you follow so their new videos get a title before you open them.</p>
${notice}
<h2>Paste a list</h2>
<form method="post" action="/connect/import">
${tokenField(o.publicMode)}
<label>Paste channel links, ids or an OPML/Takeout file's text
<textarea name="text" required></textarea></label>
<button type="submit">Import</button>
</form>
${google}`,
  );
}

export function resultPage(o: { title: string; lines: string[]; manageCode?: string }): string {
  const lines = o.lines.map((l) => `<p>${esc(l)}</p>`).join("\n");
  const code = o.manageCode
    ? `<p>Your manage code (shown once, save this to disconnect later):</p>
<code class="code">${esc(o.manageCode)}</code>`
    : "";
  return layout(
    o.title,
    `<h1>${esc(o.title)}</h1>
${lines}
${code}
<p><a href="/connect">Back</a></p>`,
  );
}

export function privacyPage(repoUrl: string): string {
  return layout(
    "Privacy",
    `<h1>Privacy</h1>
<p>This is what the server keeps, in plain words.</p>
<h2>Titles</h2>
<p>Generated titles are stored keyed by video, so the same video is answered from storage.</p>
<h2>Run history</h2>
<p>For each video a title was asked for, the server keeps a record of the run: when it ran, the
result, the model used and how long it took. For a public video it also keeps the video's
original title and channel and the caption text the title was written from; the caption text is
deleted after a limited time (90 days unless the operator changed it) and the whole record after
a year. For an unlisted or
private video nothing is kept beyond the fact that it was refused. The person who runs this
server can read these records. They do not say who asked: no invite token, account or address
is stored with a video.</p>
<h2>Invites</h2>
<p>Invite tokens are stored only as hashes, with a counter per token. A counter is never stored
alongside a video id.</p>
<h2>Channel list</h2>
<p>Channels you add are merged into one shared list. The list does not record who added a
channel. It is used to receive new-upload notifications and to check each channel's public feed
now and then.</p>
<h2>Google sign-in</h2>
<p>If you connect YouTube, the server keeps an encrypted refresh token and nothing else about your
account: no name, no email, no account id. It re-reads your subscriptions once a day (read-only
access) and adds them to the shared list. Channels that came from Google and have not been seen
for 30 days are removed. When you disconnect, the token is revoked at Google and deleted at once.
You can also remove access in your Google account permissions.</p>
<h2>YouTube API Services</h2>
<p>This server uses YouTube API Services. By using it you agree to the
<a href="https://www.youtube.com/t/terms">YouTube Terms of Service</a>, and Google handles data
under the <a href="https://policies.google.com/privacy">Google Privacy Policy</a>. You can review
or remove access at
<a href="https://myaccount.google.com/permissions">Google account permissions</a>.</p>
<h2>Contact</h2>
<p>Questions or removal requests: open an issue at <a href="${esc(repoUrl)}">${esc(repoUrl)}</a>.</p>
<p><a href="/connect">Back</a></p>`,
  );
}
