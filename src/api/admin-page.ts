/** The admin console: one self-contained page, no external assets, built with textContent only. */
export function adminPage(nonce: string): string {
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>retitle admin</title>
<style nonce="${nonce}">
body { font: 14px/1.4 system-ui, sans-serif; margin: 2rem auto; max-width: 52rem; padding: 0 1rem; }
h1 { font-size: 1.3rem; } h2 { font-size: 1.05rem; margin-top: 2rem; }
table { border-collapse: collapse; width: 100%; }
th, td { border-bottom: 1px solid #8884; padding: .3rem .5rem; text-align: left; }
input, button { font: inherit; padding: .25rem .5rem; }
code { background: #8882; padding: .1rem .3rem; word-break: break-all; }
.err { color: #b00020; } .muted { opacity: .7; }
</style>
</head>
<body>
<h1>retitle admin</h1>
<p id="auth" hidden>
  <label>Admin token <input id="token" type="password" autocomplete="off"></label>
  <button id="save">Use</button>
</p>
<p id="msg" class="err"></p>

<h2>Stats</h2>
<pre id="stats" class="muted">loading</pre>

<h2>Tokens</h2>
<form id="create"><input id="label" placeholder="label" maxlength="80" required>
  <select id="role"><option value="reader" selected>reader</option><option value="supplier">supplier</option><option value="fetcher">fetcher</option></select>
  <button>Create token</button></form>
<p id="fresh" hidden>Copy it now, it is not shown again: <code id="fresh-token"></code></p>
<table><thead><tr><th>Id</th><th>Label</th><th>Role</th><th>Created</th><th>Status</th><th></th></tr></thead>
<tbody id="tokens"></tbody></table>

<h2>Purge a video</h2>
<form id="purge"><input id="vid" placeholder="video id" maxlength="11" required> <button>Purge</button></form>

<script nonce="${nonce}">
"use strict";
const $ = (id) => document.getElementById(id);
const stored = () => sessionStorage.getItem("retitle-admin") || "";

async function api(path, method, body) {
  const headers = { "content-type": "application/json" };
  if (stored()) headers.authorization = "Bearer " + stored();
  const res = await fetch(path, {
    method: method || "GET",
    headers,
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  if (res.status === 401) {
    $("auth").hidden = false;
    throw new Error("unauthorized: enter the admin token");
  }
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || "http " + res.status);
  return data;
}

function show(error) { $("msg").textContent = error ? String(error.message || error) : ""; }
function cell(row, text) { const td = document.createElement("td"); td.textContent = text; row.append(td); return td; }

async function refresh() {
  try {
    show(null);
    const [stats, tokens] = await Promise.all([api("/admin/api/stats"), api("/admin/api/tokens")]);
    $("stats").textContent = JSON.stringify(stats, null, 2);
    const body = $("tokens");
    body.replaceChildren();
    for (const t of tokens.tokens) {
      const row = document.createElement("tr");
      cell(row, t.id);
      cell(row, t.label);
      const roleCell = cell(row, "");
      if (t.revokedAt) {
        roleCell.textContent = t.role;
      } else {
        const select = document.createElement("select");
        for (const role of ["reader", "supplier", "fetcher"]) {
          const option = document.createElement("option");
          option.value = role;
          option.textContent = role;
          option.selected = role === t.role;
          select.append(option);
        }
        select.addEventListener("change", async () => {
          try { await api("/admin/api/tokens/" + encodeURIComponent(t.id), "PATCH", { role: select.value }); await refresh(); }
          catch (e) { show(e); await refresh(); }
        });
        roleCell.append(select);
      }
      cell(row, new Date(t.createdAt * 1000).toISOString());
      cell(row, t.revokedAt ? "revoked" : "active");
      const action = cell(row, "");
      if (!t.revokedAt) {
        const button = document.createElement("button");
        button.textContent = "Revoke";
        button.addEventListener("click", async () => {
          try { await api("/admin/api/tokens/" + encodeURIComponent(t.id), "DELETE"); await refresh(); }
          catch (e) { show(e); }
        });
        action.append(button);
      }
      body.append(row);
    }
  } catch (e) { show(e); }
}

$("save").addEventListener("click", () => { sessionStorage.setItem("retitle-admin", $("token").value); refresh(); });
$("create").addEventListener("submit", async (event) => {
  event.preventDefault();
  try {
    const made = await api("/admin/api/tokens", "POST", { label: $("label").value, role: $("role").value });
    $("fresh-token").textContent = made.token;
    $("fresh").hidden = false;
    $("label").value = "";
    await refresh();
  } catch (e) { show(e); }
});
$("purge").addEventListener("submit", async (event) => {
  event.preventDefault();
  try {
    const out = await api("/admin/api/purge", "POST", { videoId: $("vid").value });
    show(out.purged ? "purged" : "nothing stored for that video");
    $("vid").value = "";
    await refresh();
  } catch (e) { show(e); }
});
refresh();
</script>
</body>
</html>
`;
}
