// ── The GUI's browser app ────────────────────────────────────────────────────
//
// Served as three routes (/, /app.js, /app.css) rather than inlined into one
// HTML string, because the CSP can then be strict: script-src 'self' and
// style-src 'self' with no 'unsafe-inline'. A local server that will happily
// spawn mint transactions should not be running inline scripts off a page whose
// only protection is a token in the URL.
//
// No framework, no build step, no CDN: the app has to work offline on a machine
// whose network is busy talking to RPC endpoints.

export function renderHtml(token: string): string {
  // The token is embedded as a data attribute rather than as inline script, so
  // no inline JS is needed.
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>minter — gui</title>
<link rel="stylesheet" href="/app.css">
</head>
<body data-token="${token}">
<header class="bar">
  <div class="brand">minter<span class="dim"> / gui</span></div>
  <div class="chips">
    <span class="chip" id="chip-actions">actions —</span>
    <span class="chip" id="chip-wallet">wallet: locked</span>
    <span class="chip" id="chip-job">idle</span>
  </div>
  <div class="unlock">
    <input id="pass" type="password" placeholder="wallet passphrase" autocomplete="off" spellcheck="false">
    <button id="unlock" class="btn">Unlock</button>
    <button id="forget" class="btn ghost">Forget</button>
  </div>
</header>

<main>
  <aside class="sidebar">
    <input id="filter" class="filter" placeholder="filter actions…" autocomplete="off">
    <div id="actions" class="actions"></div>
  </aside>

  <section class="content">
    <div class="pane form-pane">
      <div class="pane-head">
        <h2 id="action-title">Pick an action</h2>
        <span id="action-badge" class="badge hidden">can send</span>
      </div>
      <p id="action-summary" class="summary">Everything here runs the same CLI entrypoint a terminal would.</p>
      <form id="form" class="fields"></form>
      <div class="run-row">
        <button id="run" class="btn primary" disabled>Run</button>
        <span id="run-note" class="note"></span>
      </div>
      <div id="warnings" class="warnings"></div>
    </div>

    <div class="pane out-pane">
      <div class="pane-head">
        <h2>Output</h2>
        <div class="tools">
          <button id="view-toggle" class="btn ghost" disabled>table view</button>
          <button id="stop" class="btn ghost danger" disabled>stop</button>
          <button id="clear" class="btn ghost">clear</button>
        </div>
      </div>
      <pre id="out" class="out"></pre>
      <div id="table" class="table-wrap hidden"></div>
    </div>

    <div class="pane jobs-pane">
      <div class="pane-head"><h2>Runs</h2><span class="note">click to replay</span></div>
      <div id="jobs" class="jobs"></div>
    </div>
  </section>
</main>
<script src="/app.js"></script>
</body>
</html>`;
}

export function renderAppCss(): string {
  return `:root{
  --bg:#0d1117; --panel:#11161d; --panel2:#151b24; --line:#232b36; --fg:#d7dee8;
  --dim:#7d8896; --accent:#5cc8ff; --ok:#4ade80; --warn:#fbbf24; --bad:#f87171;
  --mono:ui-monospace,SFMono-Regular,Menlo,Consolas,monospace;
}
*{box-sizing:border-box}
html,body{margin:0;height:100%}
body{background:var(--bg);color:var(--fg);font:13px/1.5 var(--mono)}
.hidden{display:none !important}
.dim{color:var(--dim)}
.bar{display:flex;align-items:center;gap:16px;padding:10px 14px;background:var(--panel);
  border-bottom:1px solid var(--line);position:sticky;top:0;z-index:5;flex-wrap:wrap}
.brand{font-weight:700;letter-spacing:.5px;color:var(--accent)}
.chips{display:flex;gap:8px;flex:1;flex-wrap:wrap}
.chip{background:var(--panel2);border:1px solid var(--line);border-radius:999px;padding:2px 10px;color:var(--dim)}
.chip.on{color:var(--ok);border-color:#245c3a}
.chip.warn{color:var(--warn);border-color:#5c4a16}
.unlock{display:flex;gap:6px;align-items:center}
.unlock input{width:190px}
input,select,textarea,button{font:inherit;color:var(--fg);background:var(--panel2);
  border:1px solid var(--line);border-radius:6px;padding:6px 8px}
input:focus,select:focus,textarea:focus{outline:1px solid var(--accent);border-color:var(--accent)}
textarea{min-height:64px;resize:vertical;width:100%}
.btn{cursor:pointer;background:var(--panel2);border:1px solid var(--line)}
.btn:hover{border-color:#33465c}
.btn.primary{background:#12384f;border-color:#1d5b80;color:#cfeaff}
.btn.primary:disabled{opacity:.45;cursor:not-allowed}
.btn.ghost{background:transparent}
.btn.danger{color:var(--bad);border-color:#5c2626}
main{display:grid;grid-template-columns:260px 1fr;height:calc(100% - 53px)}
.sidebar{border-right:1px solid var(--line);background:var(--panel);overflow:auto;padding:10px}
.filter{width:100%;margin-bottom:10px}
.actions{display:flex;flex-direction:column;gap:2px}
.group{color:var(--dim);text-transform:uppercase;font-size:10px;letter-spacing:1px;margin:12px 0 4px}
.act{text-align:left;border:1px solid transparent;background:transparent;padding:6px 8px;border-radius:6px;cursor:pointer}
.act:hover{background:var(--panel2)}
.act.sel{background:#0f2b3d;border-color:#1d5b80;color:#cfeaff}
.content{display:grid;grid-template-columns:minmax(320px,420px) 1fr;grid-template-rows:auto 1fr;
  gap:10px;padding:10px;overflow:auto}
.pane{background:var(--panel);border:1px solid var(--line);border-radius:8px;padding:10px;min-height:0}
.form-pane{grid-row:1 / span 2}
.out-pane{display:flex;flex-direction:column;min-height:260px}
.jobs-pane{max-height:190px;overflow:auto}
.pane-head{display:flex;justify-content:space-between;align-items:center;gap:8px;margin-bottom:8px}
.pane-head h2{font-size:13px;margin:0;color:var(--fg)}
.tools{display:flex;gap:6px}
.fields{display:grid;grid-template-columns:1fr;gap:8px}
.field label{display:block;color:var(--dim);font-size:11px;margin-bottom:2px}
.field .hint{color:#5d6874;font-size:10px;margin-top:2px}
.field .req{color:var(--warn)}
.field.check{display:flex;align-items:center;gap:8px}
.field.check label{margin:0;color:var(--fg);font-size:12px}
.field.check input{width:16px;height:16px;accent-color:var(--accent)}
.summary{color:var(--dim);margin:0 0 10px}
.badge{background:#5c2626;color:#ffd9d9;border-radius:999px;padding:1px 8px;font-size:10px}
.run-row{display:flex;align-items:center;gap:10px;margin-top:12px}
.note{color:var(--dim);font-size:11px}
.warnings{margin-top:8px;display:flex;flex-direction:column;gap:4px}
.warn-line{color:var(--warn);font-size:11px}
.ok-line{color:var(--ok)}
.out{flex:1;overflow:auto;margin:0;white-space:pre-wrap;word-break:break-word;
  background:#0a0e13;border:1px solid var(--line);border-radius:6px;padding:8px;min-height:180px}
.out .err{color:var(--bad)}
.table-wrap{overflow:auto;max-height:100%}
table{border-collapse:collapse;width:100%;font-size:12px}
th,td{border-bottom:1px solid var(--line);padding:4px 6px;text-align:left;white-space:nowrap}
th{color:var(--dim);position:sticky;top:0;background:var(--panel)}
.jobs{display:flex;flex-direction:column;gap:4px}
.job{display:flex;gap:8px;align-items:center;border:1px solid var(--line);border-radius:6px;
  padding:4px 8px;cursor:pointer;background:var(--panel2)}
.job:hover{border-color:#33465c}
.job .ok{color:var(--ok)} .job .bad{color:var(--bad)} .job .run{color:var(--accent)}
@media (max-width:900px){
  main{grid-template-columns:1fr}
  .sidebar{border-right:none;border-bottom:1px solid var(--line);max-height:180px}
  .content{grid-template-columns:1fr}
  .form-pane{grid-row:auto}
}`;
}

export function renderAppJs(token: string): string {
  return `// token is served from the page's data attribute; it is also in the URL so a
// bookmarked tab keeps working. Never put it in a query to a third party.
const TOKEN = ${JSON.stringify(token)};
const $ = (id) => document.getElementById(id);

// Wall clock for the run timer in the chip.
let currentJob = null;
let stream = null;
let allActions = [];
let selected = null;
let view = "console";

function api(path, init) {
  const headers = Object.assign({ "x-minter-token": TOKEN }, (init && init.headers) || {});
  return fetch(path, Object.assign({}, init, { headers })).then((r) => r.json());
}

function el(tag, cls, text) {
  const node = document.createElement(tag);
  if (cls) node.className = cls;
  if (text !== undefined) node.textContent = text;
  return node;
}

function setChip(id, text, cls) {
  const chip = $(id);
  chip.textContent = text;
  chip.className = "chip" + (cls ? " " + cls : "");
}

function renderActions() {
  const host = $("actions");
  host.textContent = "";
  const filter = $("filter").value.trim().toLowerCase();
  const groups = new Map();
  for (const a of allActions) {
    if (filter && !(a.label + " " + a.id + " " + a.summary).toLowerCase().includes(filter)) continue;
    if (!groups.has(a.group)) groups.set(a.group, []);
    groups.get(a.group).push(a);
  }
  for (const [group, items] of groups) {
    host.appendChild(el("div", "group", group));
    for (const a of items) {
      const b = el("button", "act" + (selected && selected.id === a.id ? " sel" : ""), a.label);
      b.addEventListener("click", () => selectAction(a));
      host.appendChild(b);
    }
  }
}

function selectAction(action) {
  selected = action;
  renderActions();
  $("action-title").textContent = action.label;
  $("action-summary").textContent = action.summary;
  $("action-badge").classList.toggle("hidden", !action.canSend);
  const form = $("form");
  form.textContent = "";
  $("warnings").textContent = "";
  for (const f of action.fields) {
    const wrap = el("div", "field" + (f.type === "bool" ? " check" : ""));
    if (f.type === "bool") {
      const input = el("input");
      input.type = "checkbox";
      input.id = "f-" + f.key;
      const label = el("label", null, f.label);
      label.htmlFor = input.id;
      wrap.appendChild(input);
      wrap.appendChild(label);
      if (f.help) wrap.appendChild(el("div", "hint", f.help));
    } else {
      const label = el("label", null, f.label);
      label.htmlFor = "f-" + f.key;
      if (f.required) label.appendChild(el("span", "req", " *"));
      wrap.appendChild(label);
      let input;
      if (f.type === "select") {
        input = el("select");
        for (const opt of f.options || []) {
          const o = el("option", null, opt.label);
          o.value = opt.value;
          input.appendChild(o);
        }
      } else if (f.type === "json") {
        input = el("textarea");
      } else {
        input = el("input");
        input.type = f.type === "number" ? "number" : f.type === "secret" ? "password" : "text";
        if (f.placeholder) input.placeholder = f.placeholder;
      }
      input.id = "f-" + f.key;
      input.name = f.key;
      wrap.appendChild(input);
      if (f.help) wrap.appendChild(el("div", "hint", f.help));
    }
    form.appendChild(wrap);
  }
  $("run").disabled = false;
  $("run-note").textContent = action.needsWalletPass
    ? "needs the wallet file — unlock above, or the CLI will ask on stdin and stall"
    : "read-only unless marked otherwise";
}

function collectValues() {
  const values = {};
  for (const f of selected.fields) {
    const input = $("f-" + f.key);
    if (!input) continue;
    if (f.type === "bool") values[f.key] = input.checked;
    else values[f.key] = input.value;
  }
  return values;
}

function appendLine(stream_, line) {
  const out = $("out");
  const span = el("span", stream_ === "err" ? "err" : null, line + "\\n");
  out.appendChild(span);
  out.scrollTop = out.scrollHeight;
}

function renderTable() {
  const host = $("table");
  host.textContent = "";
  const lines = ($("out").textContent || "").split("\\n").filter((l) => l.includes("|"));
  const rows = lines.map((l) => l.split("|").map((c) => c.trim())).filter((r) => r.length > 1);
  if (rows.length < 2) {
    host.appendChild(el("p", "note", "no tabular output to render"));
    return;
  }
  const table = el("table");
  const thead = el("thead");
  const hr = el("tr");
  for (const cell of rows[0]) hr.appendChild(el("th", null, cell));
  thead.appendChild(hr);
  table.appendChild(thead);
  const tbody = el("tbody");
  for (const row of rows.slice(1)) {
    const tr = el("tr");
    for (const cell of row) tr.appendChild(el("td", null, cell));
    tbody.appendChild(tr);
  }
  table.appendChild(tbody);
  host.appendChild(table);
}

function follow(jobId) {
  if (stream) stream.close();
  stream = new EventSource("/api/jobs/" + jobId + "/stream?token=" + encodeURIComponent(TOKEN));
  stream.addEventListener("line", (e) => {
    const data = JSON.parse(e.data);
    appendLine(data.stream, data.line);
    setChip("chip-job", "running " + jobId.slice(0, 6), "warn");
  });
  stream.addEventListener("end", (e) => {
    const data = JSON.parse(e.data);
    setChip("chip-job", "exit " + data.exitCode, data.exitCode === 0 ? "on" : "warn");
    $("stop").disabled = true;
    stream.close();
    stream = null;
    loadJobs();
  });
  stream.onerror = () => {
    // The job may have ended between polling and subscribing; the list is truth.
    stream.close();
    stream = null;
    loadJobs();
  };
}

async function run() {
  if (!selected) return;
  $("out").textContent = "";
  $("warnings").textContent = "";
  $("run").disabled = true;
  const res = await api("/api/run", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ actionId: selected.id, values: collectValues() }),
  });
  $("run").disabled = false;
  if (res.error) {
    $("warnings").appendChild(el("div", "warn-line", res.error));
    return;
  }
  for (const w of res.warnings || []) $("warnings").appendChild(el("div", "warn-line", w));
  currentJob = res.jobId;
  $("stop").disabled = false;
  $("view-toggle").disabled = false;
  appendLine("out", "$ minter " + (res.argv || []).join(" "));
  follow(res.jobId);
}

async function loadJobs() {
  const res = await api("/api/jobs");
  const host = $("jobs");
  host.textContent = "";
  for (const job of res.jobs || []) {
    const row = el("div", "job");
    const state = job.exitCode === null ? el("span", "run", "running") : job.exitCode === 0 ? el("span", "ok", "ok") : el("span", "bad", "exit " + job.exitCode);
    row.appendChild(state);
    row.appendChild(el("span", null, job.label));
    row.appendChild(el("span", "dim", new Date(job.startedAt).toLocaleTimeString()));
    if (job.walletUnlocked) row.appendChild(el("span", "dim", "wallet"));
    row.addEventListener("click", () => {
      $("out").textContent = "";
      $("view-toggle").disabled = false;
      follow(job.id);
    });
    host.appendChild(row);
  }
  if (!(res.jobs || []).length) host.appendChild(el("p", "note", "no runs yet"));
}

async function loadActions() {
  const res = await api("/api/actions");
  allActions = res.actions || [];
  setChip("chip-actions", "actions " + allActions.length);
  setChip("chip-wallet", res.walletPassphraseHeld ? "wallet: unlocked" : "wallet: locked", res.walletPassphraseHeld ? "on" : "");
  if (!res.walletPassphraseHeld && res.wallet && res.wallet.note) {
    $("warnings").textContent = "";
    $("warnings").appendChild(el("div", "warn-line", res.wallet.note));
  }
  renderActions();
}

$("filter").addEventListener("input", renderActions);
$("run").addEventListener("click", run);
$("clear").addEventListener("click", () => { $("out").textContent = ""; $("table").textContent = ""; });
$("stop").addEventListener("click", async () => {
  if (!currentJob) return;
  await api("/api/jobs/" + currentJob + "/stop", { method: "POST" });
});
$("view-toggle").addEventListener("click", () => {
  view = view === "console" ? "table" : "console";
  $("view-toggle").textContent = view === "console" ? "table view" : "console view";
  $("out").classList.toggle("hidden", view === "table");
  $("table").classList.toggle("hidden", view === "console");
  if (view === "table") renderTable();
});
function walletNote(res) {
  const text = res.error || res.note || "";
  $("warnings").textContent = "";
  if (!text) return;
  $("warnings").appendChild(el("div", res.held ? "warn-line ok-line" : "warn-line", text));
}

$("unlock").addEventListener("click", async () => {
  const pass = $("pass").value;
  if (!pass) {
    walletNote({ note: "type the passphrase first" });
    return;
  }
  const res = await api("/api/wallet", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ passphrase: pass }),
  });
  $("pass").value = "";
  setChip("chip-wallet", res.held ? "wallet: unlocked" : "wallet: locked", res.held ? "on" : "warn");
  walletNote(res);
});
$("forget").addEventListener("click", async () => {
  await api("/api/wallet", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ passphrase: null }),
  });
  setChip("chip-wallet", "wallet: locked");
});

loadActions().then(loadJobs);`;
}

/**
 * 401 page for a browser without the token.
 *
 * The common cause is a bookmark, a reload of a tab whose URL lost the query
 * string, or a preview pane opening the bare port. It says what to do and
 * deliberately does not hint at, echo or accept the token.
 */
export function renderTokenPage(): string {
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>minter — token required</title>
<style>
body{margin:0;min-height:100vh;display:grid;place-items:center;background:#0d1117;color:#d7dee8;
  font:14px/1.6 ui-monospace,SFMono-Regular,Menlo,Consolas,monospace;padding:24px}
main{max-width:620px;border:1px solid #232b36;border-radius:10px;padding:22px 24px;background:#11161d}
h1{font-size:16px;margin:0 0 12px;color:#fbbf24}
code{background:#0a0e13;border:1px solid #232b36;border-radius:5px;padding:1px 6px;color:#5cc8ff}
p{margin:0 0 10px}
.dim{color:#7d8896}
</style>
</head>
<body>
<main>
  <h1>Token required</h1>
  <p>This is the minter GUI, and it answers only the URL it printed when it started:
  <code>http://127.0.0.1:&lt;port&gt;/?token=&lt;hex&gt;</code></p>
  <p>The token is generated per run and never written to disk, so a bare port number,
  a bookmark or a stale tab will always land here. Restart <code>--gui</code> and open
  the link it prints — or paste the token back onto the URL.</p>
  <p class="dim">Nothing was run, and nothing will run without it: this check comes
  before every other route, including the page itself.</p>
</main>
</body>
</html>`;
}
