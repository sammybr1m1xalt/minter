// ── Window glue ──────────────────────────────────────────────────────────────
//
// State lives here; every decision about *what* to send is `MinterVM` (view-model
// .js, tested in Node) or the main process (buildArgv). This file turns clicks and
// keystrokes into those calls and paints what comes back.
//
// The renderer has no Node, no fs and no network: its whole world is
// window.minter, exposed by the preload script.

(() => {
  "use strict";

  const VM = window.MinterVM;
  const api = window.minter;
  const $ = (id) => document.getElementById(id);

  const state = {
    actions: [],
    selected: null,
    values: {},
    touched: new Set(),
    attempted: false,
    jobId: null,
    lines: [],
    filter: "",
    follow: true,
    view: "console",
    wallet: { held: false, wallet: null },
    running: false,
    startedAt: 0,
    isMac: navigator.platform.toUpperCase().includes("MAC"),
    advancedOpen: false,
    palette: { open: false, query: "", index: 0, results: [] },
  };

  let timer = null;

  // ── helpers ────────────────────────────────────────────────────────────────

  function el(tag, cls, text) {
    const n = document.createElement(tag);
    if (cls) n.className = cls;
    if (text !== undefined) n.textContent = text;
    return n;
  }

  function toast(message, kind = "") {
    const t = el("div", `toast ${kind}`.trim(), message);
    $("toasts").appendChild(t);
    setTimeout(() => t.remove(), kind === "bad" ? 8000 : 5000);
  }

  function icon(path, size = 15) {
    const ns = "http://www.w3.org/2000/svg";
    const s = document.createElementNS(ns, "svg");
    s.setAttribute("viewBox", "0 0 24 24");
    s.setAttribute("width", size);
    s.setAttribute("height", size);
    s.setAttribute("fill", "none");
    s.setAttribute("stroke", "currentColor");
    s.setAttribute("stroke-width", "1.7");
    s.setAttribute("stroke-linecap", "round");
    s.setAttribute("stroke-linejoin", "round");
    const p = document.createElementNS(ns, "path");
    p.setAttribute("d", path);
    s.appendChild(p);
    return s;
  }

  const GLYPHS = {
    Mint: "M13 2 4.5 13.5H11l-1 8.5 8.5-11.5H12z",
    Discover: "M12 3a9 9 0 1 0 0 18 9 9 0 0 0 0-18Zm0 4.5a4.5 4.5 0 1 0 0 9 4.5 4.5 0 0 0 0-9Z",
    Inspect: "M10.5 4a6.5 6.5 0 1 0 0 13 6.5 6.5 0 0 0 0-13ZM15.5 15.5 21 21",
    Health: "M3 12h4l2.5-6 3 12 2.5-6h6",
    Trade: "M4 8h13l-3-3m3 11H4l3 3",
    Liquidity: "M12 3c3.5 4.2 6 7.1 6 10a6 6 0 0 1-12 0c0-2.9 2.5-5.8 6-10Z",
    Wallet: "M3 8.5A2.5 2.5 0 0 1 5.5 6H19v12H5.5A2.5 2.5 0 0 1 3 15.5v-7Zm13 3.5h2",
    Logs: "M6 3h9l3 3v15H6zM9 9h6M9 13h6M9 17h4",
  };

  // ── sidebar ────────────────────────────────────────────────────────────────

  function renderSidebar() {
    const host = $("action-list");
    host.textContent = "";
    for (const { group, actions } of VM.groupActions(state.actions)) {
      const head = el("div", "group-label");
      head.appendChild(el("span", null, group));
      head.appendChild(el("span", "g-count", String(actions.length)));
      host.appendChild(head);

      for (const action of actions) {
        const b = el("button", "act" + (state.selected && state.selected.id === action.id ? " sel" : ""));
        const g = el("span", "glyph");
        g.appendChild(icon(GLYPHS[group] || GLYPHS.Inspect, 14));
        b.appendChild(g);
        b.appendChild(el("span", "label", action.label.replace(/ — .*$/, "")));
        if (action.canSend) b.appendChild(el("span", "bolt", "⚡"));
        b.title = `${action.label}\n\n${action.summary}`;
        b.addEventListener("click", () => selectAction(action));
        host.appendChild(b);
      }
    }
    $("sb-actions").textContent = `${state.actions.length} actions`;
  }

  // ── palette ────────────────────────────────────────────────────────────────

  function paletteResults(query) {
    return VM.searchActions(state.actions, query).slice(0, 40);
  }

  function renderPalette() {
    const list = $("palette-list");
    list.textContent = "";
    state.palette.results = paletteResults(state.palette.query);
    if (!state.palette.results.length) {
      list.appendChild(el("div", "pal-empty", "No action matches that."));
      return;
    }
    if (state.palette.index >= state.palette.results.length) state.palette.index = 0;

    state.palette.results.forEach((action, i) => {
      const row = el("div", "pal-item" + (i === state.palette.index ? " on" : ""));
      row.appendChild(el("span", "pal-group", action.group));
      row.appendChild(el("span", "pal-label", action.label.replace(/ — .*$/, "")));
      row.appendChild(el("span", "pal-desc", action.summary));
      if (action.canSend) row.appendChild(el("span", "bolt", "⚡"));
      row.addEventListener("mouseenter", () => {
        state.palette.index = i;
        renderPaletteHighlight();
      });
      row.addEventListener("click", () => {
        closePalette();
        selectAction(action);
      });
      list.appendChild(row);
    });
  }

  function renderPaletteHighlight() {
    const rows = $("palette-list").querySelectorAll(".pal-item");
    rows.forEach((row, i) => row.classList.toggle("on", i === state.palette.index));
    const active = rows[state.palette.index];
    if (active && active.scrollIntoView) active.scrollIntoView({ block: "nearest" });
  }

  function openPalette() {
    state.palette.open = true;
    state.palette.query = "";
    state.palette.index = 0;
    $("palette").hidden = false;
    $("palette-input").value = "";
    renderPalette();
    $("palette-input").focus();
  }

  function closePalette() {
    state.palette.open = false;
    $("palette").hidden = true;
  }

  function paletteChoose() {
    const action = state.palette.results[state.palette.index];
    if (!action) return;
    closePalette();
    selectAction(action);
  }

  // ── form ───────────────────────────────────────────────────────────────────

  function fieldControl(field) {
    let input;
    if (field.type === "select") {
      input = document.createElement("select");
      for (const opt of field.options || []) {
        const o = document.createElement("option");
        o.value = opt.value;
        o.textContent = opt.label;
        input.appendChild(o);
      }
    } else if (field.type === "json") {
      input = document.createElement("textarea");
      input.spellcheck = false;
    } else if (field.type === "bool") {
      input = document.createElement("input");
      input.type = "checkbox";
    } else {
      input = document.createElement("input");
      input.type = field.type === "number" ? "text" : field.type === "secret" ? "password" : "text";
      if (field.placeholder) input.placeholder = field.placeholder;
      input.spellcheck = false;
      input.autocomplete = "off";
    }
    input.id = `f-${field.key}`;
    input.dataset.key = field.key;
    return input;
  }

  function renderField(field) {
    const wrap = el("div", "field" + (field.type === "bool" ? " check" : "") + (field.type === "json" ? " json" : ""));
    wrap.dataset.key = field.key;

    if (field.type === "bool") {
      const input = fieldControl(field);
      input.checked = state.values[field.key] === true;
      input.addEventListener("change", () => {
        state.values[field.key] = input.checked;
        state.touched.add(field.key);
        refresh();
      });
      wrap.appendChild(input);
      const label = el("label", null, field.label);
      label.htmlFor = input.id;
      wrap.appendChild(label);
      return wrap;
    }

    const label = el("label", null, field.label);
    label.htmlFor = `f-${field.key}`;
    if (field.required) label.appendChild(el("span", "req", "*"));
    wrap.appendChild(label);

    const input = fieldControl(field);
    const current = state.values[field.key];
    if (input.type === "checkbox") input.checked = current === true;
    else input.value = current == null ? "" : String(current);

    const onInput = () => {
      state.values[field.key] = input.type === "checkbox" ? input.checked : input.value;
      state.touched.add(field.key);
      refresh({ keepFocus: field.key });
    };
    input.addEventListener("input", onInput);
    input.addEventListener("change", onInput);
    input.addEventListener("blur", () => paintValidation());
    wrap.appendChild(input);

    if (field.help) wrap.appendChild(el("div", "help", field.help));
    return wrap;
  }

  function renderForm() {
    const action = state.selected;
    const form = $("form");
    form.textContent = "";
    if (!action) return;

    $("a-group").textContent = action.group;
    $("a-id").textContent = action.id;
    $("a-label").textContent = action.label;
    $("a-summary").textContent = action.summary;
    $("a-send").hidden = !action.canSend;
    const tile = $("a-icon");
    tile.textContent = "";
    tile.appendChild(icon(GLYPHS[action.group] || GLYPHS.Inspect, 19));

    for (const { section, fields } of VM.groupFields(action, state.values)) {
      const advanced = section === "Advanced";
      if (advanced && !state.advancedOpen) {
        // Folded away, but never silently: the count and any error inside it show.
        const toggle = el("button", "sec-toggle", "");
        toggle.type = "button";
        toggle.appendChild(el("span", "chev", "▶"));
        toggle.appendChild(el("span", null, "More options"));
        const errs = fields.filter((f) => VM.validate({ fields: [f] }, state.values)[f.key]).length;
        toggle.appendChild(el("span", "count", errs ? `${errs} need attention` : `${fields.length} fields`));
        toggle.addEventListener("click", () => {
          state.advancedOpen = true;
          renderForm();
          // Opened at the bottom of a long form: bring it into view or it looks
          // like the click did nothing.
          const opened = $("form").querySelector(".sec-advanced");
          if (opened && opened.scrollIntoView) opened.scrollIntoView({ block: "nearest" });
        });
        form.appendChild(toggle);
        continue;
      }

      const sec = el("div", "sec" + (advanced ? " sec-advanced" : ""));
      const head = el("div", "sec-head");
      head.appendChild(el("span", null, section));
      head.appendChild(el("span", "line"));
      if (advanced) {
        const hide = el("button", "sec-collapse", "hide");
        hide.type = "button";
        hide.addEventListener("click", () => {
          state.advancedOpen = false;
          renderForm();
        });
        head.appendChild(hide);
      }
      sec.appendChild(head);

      const grid = el("div", "sec-grid");
      for (const field of fields) grid.appendChild(renderField(field));
      sec.appendChild(grid);
      form.appendChild(sec);
    }
    paintValidation();
  }

  function paintValidation() {
    const action = state.selected;
    if (!action) return;
    const errors = VM.validate(action, state.values);
    for (const wrap of $("form").querySelectorAll(".field")) {
      const key = wrap.dataset.key;
      const visible = state.attempted || state.touched.has(key);
      const msg = visible ? errors[key] : undefined;
      wrap.classList.toggle("bad", !!msg);
      const old = wrap.querySelector(".err");
      if (old) old.remove();
      if (msg) wrap.appendChild(el("div", "err", msg));
    }
  }

  function refresh(opts = {}) {
    const action = state.selected;
    if (!action) return;

    const keysNow = VM.visibleFields(action, state.values).map((f) => f.key).join(",");
    if (keysNow !== state.paintedKeys) {
      state.paintedKeys = keysNow;
      const focusKey = opts.keepFocus;
      renderForm();
      if (focusKey) {
        const node = $(`f-${focusKey}`);
        if (node && node.focus) {
          node.focus();
          if (node.setSelectionRange && typeof node.value === "string") {
            const end = node.value.length;
            try {
              node.setSelectionRange(end, end);
            } catch (_) {
              /* not a text control */
            }
          }
        }
      }
    } else {
      paintValidation();
    }

    // Run stays clickable even when the form is incomplete: a dead button with no
    // explanation is the worst possible refusal. Clicking it marks the fields that
    // are wrong and says why.
    $("run").disabled = state.running;
    $("run").classList.toggle("needs", !VM.isReady(action, state.values));
    const cmd = VM.formatArgv(previewArgv(action));
    $("argv-preview").textContent = cmd;
    $("argv-preview").title = cmd;
  }

  /**
   * A preview for the operator's eye. The main process builds the real argv with
   * buildArgv; if the two ever disagree, its refusal is what they see.
   */
  function previewArgv(action) {
    const values = VM.collect(action, state.values);
    const argv = [];
    for (const field of VM.visibleFields(action, values)) {
      const raw = values[field.key];
      const present = raw !== undefined && raw !== null && String(raw).trim() !== "" && raw !== false;
      if (!present) continue;
      if (field.type === "bool") {
        if (field.flag) argv.push(field.flag);
        continue;
      }
      if (field.type === "secret") continue;
      if (field.flag) argv.push(field.flag, String(raw));
      else argv.push(String(raw));
    }
    const prefix = COMMAND_FLAGS[action.id];
    if (prefix) argv.unshift(prefix);
    return argv;
  }

  const COMMAND_FLAGS = {
    mints: "--mints", hot: "--hot", doctor: "--doctor", classify: "--classify",
    selectors: "--selectors", "auth-scan": "--auth-scan", "site-plan": "--site-plan",
    scan: "--scan", fcfs: "--fcfs", scatter: "--scatter", eligibility: "--eligibility",
    snipe: "--snipe", "tokens-hot": "--tokens-hot", "token-buy": "--token-buy",
    "volume-sweep": "--volume-sweep", "lp-inspect": "--lp-inspect", "lp-create": "--lp-create",
    "lp-supply": "--lp-supply", "reveal-scan": "--reveal-scan", "drop-uri": "--drop-uri",
    confirm: "--confirm", logger: "--logger",
  };

  // ── console ────────────────────────────────────────────────────────────────

  function appendLine(stream, line) {
    if (state.filter && !VM.stripAnsi(line).toLowerCase().includes(state.filter.toLowerCase())) return;
    const node = el("span", "ln");
    for (const seg of VM.ansiSegments(line)) {
      const s = document.createElement("span");
      if (seg.cls) s.className = seg.cls;
      s.textContent = seg.text;
      node.appendChild(s);
    }
    if (stream === "err" && !node.querySelector("[class*='fg-']")) node.className = "ln err";
    $("out").appendChild(node);
    $("out-empty").hidden = true;
    if (state.follow) $("out").scrollTop = $("out").scrollHeight;
  }

  function rerenderConsole() {
    $("out").textContent = "";
    for (const entry of state.lines) appendLine(entry.stream, entry.line);
    $("out-empty").hidden = state.lines.length > 0;
    $("stat-lines").textContent = `${state.lines.length} lines`;
  }

  function renderTable() {
    const host = $("tablev");
    host.textContent = "";
    const table = VM.parseTable(state.lines.map((l) => l.line));
    if (!table) {
      host.appendChild(el("p", "dim", "No tabular output in this run."));
      return;
    }
    host.appendChild(
      el("div", "table-meta", `${table.rows.length} row${table.rows.length === 1 ? "" : "s"} · ${table.header.length} columns · parsed from the raw output`)
    );
    const t = el("table");
    const thead = el("thead");
    const hr = el("tr");
    for (const cell of table.header) hr.appendChild(el("th", null, cell));
    thead.appendChild(hr);
    t.appendChild(thead);
    const body = el("tbody");
    for (const row of table.rows) {
      const tr = el("tr");
      for (const cell of row) tr.appendChild(el("td", null, cell));
      body.appendChild(tr);
    }
    t.appendChild(body);
    host.appendChild(t);
  }

  async function renderRuns() {
    const host = $("runs");
    host.textContent = "";
    const jobs = await api.listJobs();
    if (!jobs.length) {
      host.appendChild(el("p", "dim", "No runs yet."));
      return;
    }
    for (const job of jobs) {
      const row = el("div", "run-row");
      const text = job.exitCode === null ? "running" : job.exitCode === 0 ? "ok" : `exit ${job.exitCode}`;
      const cls = job.exitCode === null ? "state-run" : job.exitCode === 0 ? "state-ok" : "state-bad";
      row.appendChild(el("span", cls, text));
      row.appendChild(el("span", "r-label", job.label.replace(/ — .*$/, "")));
      row.appendChild(el("span", "dim", VM.fmtDuration((job.endedAt ?? Date.now()) - job.startedAt)));
      row.appendChild(el("span", "dim", `${job.lineCount} lines`));
      if (job.walletUnlocked) row.appendChild(el("span", "dim", "· wallet"));
      row.addEventListener("click", async () => {
        const replay = await api.replay(job.id);
        if (!replay) return;
        state.jobId = job.id;
        state.lines = replay.lines.slice();
        setView("console");
        rerenderConsole();
        $("job-head").hidden = false;
        $("job-cmd").textContent = job.argv && job.argv.length ? VM.formatArgv(job.argv) : job.label;
        $("job-time").textContent = VM.fmtDuration((job.endedAt ?? Date.now()) - job.startedAt);
        setJobState(job.exitCode);
      });
      host.appendChild(row);
    }
  }

  function setJobState(exitCode) {
    const node = $("job-state");
    node.className = "job-state" + (exitCode === null ? "" : exitCode === 0 ? " ok" : " bad");
    node.textContent = exitCode === null ? "running" : exitCode === 0 ? "exit 0" : `exit ${exitCode}`;
  }

  function setView(view) {
    state.view = view;
    document.querySelector("main").classList.toggle("table-mode", view === "table");
    $("out").hidden = view !== "console";
    $("tablev").hidden = view !== "table";
    $("runs").hidden = view !== "runs";
    $("out-empty").hidden = view !== "console" || state.lines.length > 0;
    for (const tab of document.querySelectorAll(".tab")) tab.classList.toggle("on", tab.dataset.view === view);
    if (view === "table") renderTable();
    if (view === "runs") void renderRuns();
  }

  // ── wallet ─────────────────────────────────────────────────────────────────

  function paintWallet() {
    const held = state.wallet.held;
    const count = state.wallet.wallet && state.wallet.wallet.walletCount;
    const label = held ? `unlocked${count == null ? "" : ` · ${count}`}` : "locked";
    $("wallet-dot").classList.toggle("on", held);
    $("sb-dot").classList.toggle("on", held);
    $("wallet-text").textContent = label;
    $("sb-wallet").textContent = `wallet ${label}`;
    $("wallet-path").textContent = state.wallet.wallet ? state.wallet.wallet.path : "";
  }

  async function refreshWallet() {
    state.wallet = await api.walletState();
    paintWallet();
  }

  // ── actions ────────────────────────────────────────────────────────────────

  function selectAction(action) {
    state.selected = action;
    state.values = {};
    state.touched = new Set();
    state.attempted = false;
    state.advancedOpen = false;
    state.paintedKeys = "";
    $("empty").hidden = true;
    $("action").hidden = false;
    $("warnings").textContent = "";
    renderSidebar();
    renderForm();
    refresh();
    const first = $("form").querySelector("input:not([type=checkbox]), select, textarea");
    if (first && first.focus) first.focus();
  }

  function startTimer() {
    stopTimer();
    state.startedAt = Date.now();
    timer = setInterval(() => {
      const ms = Date.now() - state.startedAt;
      $("run-chip-time").textContent = VM.fmtDuration(ms);
      $("job-time").textContent = VM.fmtDuration(ms);
    }, 200);
  }

  function stopTimer() {
    if (timer) clearInterval(timer);
    timer = null;
  }

  async function run() {
    const action = state.selected;
    if (!action) return;
    state.attempted = true;
    paintValidation();
    if (!VM.isReady(action, state.values)) {
      // A collapsed section must not hide the reason a run will not start.
      const errors = VM.validate(action, state.values);
      const inAdvanced = VM.visibleFields(action, state.values).some(
        (f) => VM.sectionFor(f) === "Advanced" && errors[f.key]
      );
      if (inAdvanced) {
        state.advancedOpen = true;
        renderForm();
      }
      toast("some fields need attention — they are marked in the form", "warn");
      const firstBad = $("form").querySelector(".field.bad input, .field.bad select, .field.bad textarea");
      if (firstBad && firstBad.focus) firstBad.focus();
      return;
    }

    const res = await api.run(action.id, VM.collect(action, state.values));
    if (!res.ok) {
      toast(res.error, "bad");
      return;
    }
    state.jobId = res.jobId;
    state.lines = [];
    state.running = true;
    $("out").textContent = "";
    $("out-empty").hidden = true;
    $("run").disabled = true;
    $("run-chip").hidden = false;
    $("run-chip-text").textContent = action.id;
    $("run-chip-time").textContent = "0.0s";
    $("job-head").hidden = false;
    $("job-cmd").textContent = VM.formatArgv(res.argv);
    $("job-time").textContent = "0.0s";
    setJobState(null);
    $("stat-state").textContent = "running";
    $("stat-exit").textContent = "";
    startTimer();
    setView("console");
    appendLine("out", `$ ${VM.formatArgv(res.argv)}`);

    const box = $("warnings");
    box.textContent = "";
    const warnings = res.warnings || [];
    for (const w of warnings) box.appendChild(el("div", "w", w));
    // One toast, not one per warning: the strip below the form already lists them
    // all, and a wall of toasts hides the output that just started arriving.
    if (warnings.length) toast(warnings[0], warnings.some((w) => /can send/i.test(w)) ? "warn" : "");
  }

  function finishRun(exitCode) {
    state.running = false;
    stopTimer();
    if (state.startedAt) $("job-time").textContent = VM.fmtDuration(Date.now() - state.startedAt);
    $("run-chip").hidden = true;
    $("stat-state").textContent = "idle";
    $("stat-exit").textContent = exitCode === null ? "stopped" : `exit ${exitCode}`;
    $("stat-exit").className = exitCode === 0 ? "state-ok" : "state-bad";
    setJobState(exitCode);
    refresh();
    if (exitCode !== 0) toast(`finished with exit ${exitCode === null ? "unknown" : exitCode}`, "warn");
  }

  // ── wiring ─────────────────────────────────────────────────────────────────

  function wire() {
    $("palette-open").addEventListener("click", openPalette);
    $("palette").addEventListener("click", (e) => {
      if (e.target === $("palette")) closePalette();
    });
    $("palette-input").addEventListener("input", (e) => {
      state.palette.query = e.target.value;
      state.palette.index = 0;
      renderPalette();
    });
    $("palette-input").addEventListener("keydown", (e) => {
      if (e.key === "ArrowDown") {
        e.preventDefault();
        state.palette.index = Math.min(state.palette.index + 1, state.palette.results.length - 1);
        renderPaletteHighlight();
      } else if (e.key === "ArrowUp") {
        e.preventDefault();
        state.palette.index = Math.max(state.palette.index - 1, 0);
        renderPaletteHighlight();
      } else if (e.key === "Enter") {
        e.preventDefault();
        paletteChoose();
      } else if (e.key === "Escape") {
        e.preventDefault();
        closePalette();
      }
    });

    $("run").addEventListener("click", run);
    $("stop").addEventListener("click", async () => {
      if (state.jobId) await api.stop(state.jobId);
      toast("sent SIGTERM", "warn");
    });
    $("copy-cmd").addEventListener("click", async () => {
      try {
        await navigator.clipboard.writeText($("argv-preview").textContent);
        toast("command copied", "ok");
      } catch (e) {
        toast("clipboard refused", "bad");
      }
    });

    $("wallet-chip").addEventListener("click", () => {
      $("wallet-pop").hidden = !$("wallet-pop").hidden;
      if (!$("wallet-pop").hidden) $("pass").focus();
    });
    $("pop-close").addEventListener("click", () => ($("wallet-pop").hidden = true));
    $("unlock").addEventListener("click", async () => {
      const pass = $("pass").value;
      if (!pass) return toast("type the passphrase first", "warn");
      const res = await api.unlock(pass);
      $("pass").value = "";
      $("wallet-note").textContent = res.note;
      $("wallet-note").className = `pop-note ${res.held ? "ok" : "bad"}`;
      await refreshWallet();
      toast(res.note, res.held ? "ok" : "bad");
      if (res.held) $("wallet-pop").hidden = true;
    });
    $("pass").addEventListener("keydown", (e) => {
      if (e.key === "Enter") $("unlock").click();
    });
    $("forget").addEventListener("click", async () => {
      await api.forget();
      await refreshWallet();
      $("wallet-note").textContent = "Passphrase dropped.";
      toast("wallet passphrase forgotten", "ok");
    });

    $("filter").addEventListener("input", (e) => {
      state.filter = e.target.value;
      rerenderConsole();
    });
    $("follow").addEventListener("click", () => {
      state.follow = !state.follow;
      $("follow").classList.toggle("on", state.follow);
    });
    $("clear").addEventListener("click", () => {
      state.lines = [];
      rerenderConsole();
      $("stat-lines").textContent = "0 lines";
    });
    $("copy").addEventListener("click", async () => {
      const text = state.lines.map((l) => VM.stripAnsi(l.line)).join("\n");
      try {
        await navigator.clipboard.writeText(text);
        toast(`${state.lines.length} lines copied`, "ok");
      } catch (e) {
        toast("clipboard refused", "bad");
      }
    });
    for (const tab of document.querySelectorAll(".tab")) {
      tab.addEventListener("click", () => setView(tab.dataset.view));
    }

    window.addEventListener("keydown", (e) => {
      const mod = e.metaKey || e.ctrlKey;
      if (mod && e.key.toLowerCase() === "k") {
        e.preventDefault();
        if (state.palette.open) closePalette();
        else openPalette();
        return;
      }
      if (mod && e.key === "Enter" && !$("action").hidden && !state.running) {
        e.preventDefault();
        void run();
      }
      if (e.key === "Escape") {
        if (state.palette.open) closePalette();
        $("wallet-pop").hidden = true;
      }
    });

    api.onLine(({ stream, line }) => {
      state.lines.push({ stream, line });
      appendLine(stream, line);
      $("stat-lines").textContent = `${state.lines.length} lines`;
    });
    api.onEnd(({ exitCode }) => finishRun(exitCode));
  }

  async function boot() {
    const mod = state.isMac ? "⌘" : "Ctrl ";
    $("search-kbd").textContent = `${mod}K`;
    $("e-k").textContent = `${mod}K`;
    $("e-r").textContent = `${mod}↵`;
    $("run").innerHTML = `Run <kbd>${mod}↵</kbd>`;
    state.actions = await api.listActions();
    renderSidebar();
    await refreshWallet();
    wire();
    if (state.wallet.wallet && state.wallet.wallet.note) $("wallet-note").textContent = state.wallet.wallet.note;
  }

  boot();
})();
