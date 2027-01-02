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
    /** When the last output line arrived: a silent child has to be able to say so. */
    lastLineAt: 0,
    /**
     * The run that was on screen when this one started.
     *
     * The table an operator picked from used to vanish the instant the pick ran, so
     * the row being acted on was gone from the window at exactly the moment it
     * mattered. Kept here as a fold above the new output, out of `state.lines`, so
     * the Table tab and Copy still describe the current run only.
     */
    prev: null,
    lastExit: null,
    lastExitWord: null,
    startedAt: 0,
    isMac: navigator.platform.toUpperCase().includes("MAC"),
    advancedOpen: false,
    palette: { open: false, query: "", index: 0, results: [] },
    /** When the fire time was last set — the clock measures from here. */
    armedAt: 0,
    plan: null,
    /** A run stopped at the locked wallet; the console asks for the passphrase. */
    awaitingWallet: false,
    /** True on the automatic re-run after an unlock, so a second lock cannot loop. */
    autoRerunUsed: false,
    /**
     * Contracts a scan has reported, and where they came from.
     *
     * `--hot` prints a numbered table and, in a terminal, asks which numbers to
     * target. Through a pipe there is no prompt, so the child prints the table,
     * refuses with "pass --target" and exits — and the rows sit in the transcript
     * doing nothing. They are kept here so the form can offer them as a choice
     * instead of asking a person to remember numbers from a scrollback.
     */
    reported: { chain: null, actionId: null, rows: [], at: 0 },
    /**
     * Which reported rows are ticked, keyed by what the row IS.
     *
     * A contract row is keyed by its address, never its rank: a rank is a position
     * in one report, and the run that acts re-scans — measured, rank 1 and rank 2
     * swapped contracts inside 25s. A selector row is keyed by its rank (that is
     * exactly what `--select` takes) and a token row by its id.
     */
    picked: new Set(),
    /**
     * How many rows the last run ranked without being told which to target.
     *
     * The child says "no TTY: pass --target" and exits 2, which is true of the CLI
     * and meaningless in a window. Recorded so the window can name the ending it
     * actually reached and leave the run one tick away instead of calling it a
     * failure.
     */
    awaitingTarget: null,
    /** Last run's display line, for runs that have no argv (a picked-contract probe). */
    lastCommand: null,
    /** Lines that arrived for a job before it was adopted, keyed by job id. */
    heldLines: new Map(),
    /** The argv the running child was given, so endings can be read back from it. */
    lastArgv: [],
  };

  let timer = null;
  let clockTimer = null;

  // A long mint can print tens of thousands of lines. The main process already
  // keeps a bounded buffer; the window must too, or the DOM (one element per
  // line) becomes the thing that makes the app feel slow.
  const MAX_LINES = 6000;

  // The fleet panel is driven by the run's event stream (src/run-events.ts), not
  // by its prose. Kept beside `state` rather than inside it: it is derived data,
  // rebuilt from events, and must never be mistaken for the document model.
  const fleet = {
    state: MinterFleet.createState(),
    dirty: false,
    timer: null,
  };

  // ── helpers ────────────────────────────────────────────────────────────────

  function el(tag, cls, text) {
    const n = document.createElement(tag);
    if (cls) n.className = cls;
    if (text !== undefined) n.textContent = text;
    return n;
  }

  const TOAST = {
    ok: { icon: "✓", title: "done" },
    warn: { icon: "!", title: "careful" },
    bad: { icon: "✕", title: "refused" },
    "": { icon: "i", title: "note" },
  };

  function toast(message, kind = "", title) {
    const meta = TOAST[kind] || TOAST[""];
    const t = el("div", `toast ${kind}`.trim());
    t.appendChild(el("div", "t-icon", meta.icon));
    const text = el("div");
    text.appendChild(el("div", "t-title", title || meta.title));
    text.appendChild(el("div", "t-body", message));
    t.appendChild(text);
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

  // One shape per group, drawn on the same 24-box with the same stroke so the
  // list reads as a set rather than a pile of unrelated doodles.
  const GLYPHS = {
    Mint: "M13 2.5 5 13h5.4l-.9 8.5 8-11h-5.4z",
    Discover: "M3.5 17.5 9 12l3 3 5.5-6.5M14 8.5h4v4",
    Inspect: "M10.8 4.2a6.6 6.6 0 1 0 0 13.2 6.6 6.6 0 0 0 0-13.2ZM15.6 15.6 20.5 20.5",
    Health: "M3 12h3.6l2-5.2 3.2 10.4 2.2-5.2H21",
    Trade: "M4 8.5h13.5L15 6m2.5 9.5H4L6.5 18",
    Liquidity: "M12 3.4c3.5 4.1 5.4 6.7 5.4 9.2a5.4 5.4 0 0 1-10.8 0c0-2.5 1.9-5.1 5.4-9.2Z",
    Wallet: "M3.5 8.6A2.6 2.6 0 0 1 6.1 6h12.4a1 1 0 0 1 1 1v10a1 1 0 0 1-1 1H6.1a2.6 2.6 0 0 1-2.6-2.6zM15 12.5h3.5",
    Logs: "M6.5 4h8l3.5 3.5V20H6.5zM9.5 10h5M9.5 13.5h5M9.5 17h3",
  };

  // ── sidebar ────────────────────────────────────────────────────────────────

  function renderSidebar() {
    const host = $("action-list");
    host.textContent = "";
    for (const { group, actions } of VM.groupActions(state.actions)) {
      const head = el("div", "group-label");
      head.appendChild(el("span", null, group));
      head.appendChild(el("span", "g-line"));
      head.appendChild(el("span", "g-count", String(actions.length)));
      host.appendChild(head);

      for (const action of actions) {
        const b = el("button", "act" + (state.selected && state.selected.id === action.id ? " sel" : ""));
        const g = el("span", "glyph");
        g.appendChild(icon(GLYPHS[group] || GLYPHS.Inspect, 13));
        b.appendChild(g);
        b.appendChild(el("span", "label", action.label.replace(/ — .*$/, "")));
        if (action.canSend) b.appendChild(el("span", "bolt"));
        b.title = `${action.label}\n\n${action.summary}`;
        if (state.selected && state.selected.id === action.id) b.setAttribute("aria-current", "true");
        b.addEventListener("click", () => selectAction(action));
        host.appendChild(b);
      }
    }
    $("side-count").textContent = `${state.actions.length}`;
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
      if (action.canSend) row.appendChild(el("span", "bolt"));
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

  /** Keeps Tab inside the palette while it is open: a modal that leaks is a trap. */
  function trapTab(event, host, fields) {
    if (event.key !== "Tab") return false;
    const items = [...host.querySelectorAll("button, input, [tabindex]:not([tabindex='-1'])")].filter(
      (el) => !el.disabled && el.offsetParent !== null
    );
    if (!items.length) return false;
    const first = items[0];
    const last = items[items.length - 1];
    if (!event.shiftKey && event.target === last) {
      event.preventDefault();
      first.focus();
      return true;
    }
    if (event.shiftKey && event.target === first) {
      event.preventDefault();
      last.focus();
      return true;
    }
    return false;
  }

  function openPalette() {
    state.palette.returnFocus = document.activeElement;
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
    const back = state.palette.returnFocus;
    state.palette.returnFocus = null;
    if (back && back.focus && document.contains(back)) back.focus();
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

    if (field.type === "choice") {
      // A question, not a flag: the positions are the answers the CLI has, and the
      // chosen one puts its own tokens on the command line (see VM.argvFor).
      wrap.classList.add("field-choice");
      const head = el("div", "ch-head");
      head.appendChild(el("span", "ch-label", field.label));
      if (field.required) head.appendChild(el("span", "req", "required"));
      if (field.flag) head.appendChild(el("span", "flag", field.flag));
      wrap.appendChild(head);

      const pick = VM.choicePick(field, state.values);
      const seg = el("div", "seg");
      seg.setAttribute("role", "radiogroup");
      seg.setAttribute("aria-label", field.label);
      for (const choice of field.choices || []) {
        const on = pick && pick.value === choice.value;
        const btn = el("button", "seg-opt" + (on ? " on" : ""));
        btn.type = "button";
        btn.setAttribute("role", "radio");
        btn.setAttribute("aria-checked", on ? "true" : "false");
        btn.dataset.value = choice.value;
        btn.appendChild(el("span", "so-label", choice.label));
        if (choice.note) btn.appendChild(el("span", "so-note", choice.note));
        btn.addEventListener("click", () => {
          state.values[field.key] = choice.value;
          state.touched.add(field.key);
          refresh();
          // The form may have re-rendered (a chosen position can add a field), so the
          // press is found again rather than held as a stale node.
          const again = $("form").querySelector(`.field-choice[data-key="${field.key}"] .seg-opt[data-value="${choice.value}"]`);
          if (again && again.focus) again.focus();
        });
        seg.appendChild(btn);
      }
      wrap.appendChild(seg);

      // What this choice means, in money: filled in by paintTrigger.
      wrap.appendChild(el("div", "trigger-fact"));
      if (field.help) wrap.appendChild(el("div", "help", field.help));
      return wrap;
    }

    if (field.type === "bool") {
      // A machine switch: the label is the row, the switch is the control.
      wrap.classList.add("field-switch");
      const input = fieldControl(field);
      input.checked = state.values[field.key] === true;
      input.addEventListener("change", () => {
        state.values[field.key] = input.checked;
        state.touched.add(field.key);
        refresh();
      });
      const label = el("label", null, "");
      label.htmlFor = input.id;
      label.appendChild(el("span", "sw-text", field.label));
      if (field.flag) label.appendChild(el("span", "flag", field.flag));
      const knob = el("span", "sw");
      knob.setAttribute("aria-hidden", "true");
      knob.appendChild(el("i"));
      label.appendChild(knob);
      wrap.appendChild(input);
      wrap.appendChild(label);
      return wrap;
    }

    const label = el("label", null, field.label);
    label.htmlFor = `f-${field.key}`;
    // Says the word rather than a mark: an asterisk with no legend is a puzzle.
    if (field.required) label.appendChild(el("span", "req", "required"));
    // The window is a driver over the CLI; saying which flag a field becomes is
    // the honest label for it, and it teaches the command line as you go.
    if (field.flag) label.appendChild(el("span", "flag", field.flag));
    wrap.appendChild(label);

    const input = fieldControl(field);
    const current = state.values[field.key];
    if (input.type === "checkbox") input.checked = current === true;
    else input.value = current == null ? "" : String(current);

    const onInput = () => {
      state.values[field.key] = input.type === "checkbox" ? input.checked : input.value;
      state.touched.add(field.key);
      // The clock measures from the moment a fire time was set, so the hairline
      // under the countdown means something.
      if (field.key === "at") {
        state.armedAt = String(input.value).trim() ? Date.now() : 0;
        state.fired = false;
      }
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
    // The registry names actions "Mints — inspect selectors, then fire". The window
    // shows the name; the sentence after the dash is the summary's job.
    $("a-label").textContent = action.label.replace(/ — .*$/, "");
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

      // The Trigger section is a card with its own heading (the choice's label), so
      // it does not also get a section rule: two headings over one control read as a
      // table of contents for a single row.
      const sec = el("div", "sec" + (advanced ? " sec-advanced" : "") + (section === "Trigger" ? " sec-trigger" : ""));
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
      if (section !== "Trigger") sec.appendChild(head);

      const grid = el("div", "sec-grid");
      for (const field of fields) grid.appendChild(renderField(field));
      // The report is offered once, at the end of Details, whether or not the raw
      // rank field is visible: it is the menu, and `--target` is only how the run
      // says what was ticked.
      if (section === "Details") {
        const picker = reportPicker(action);
        if (picker) grid.appendChild(picker);
      }
      sec.appendChild(grid);
      form.appendChild(sec);
    }
    paintValidation();
  }

  /**
   * The menu after a report: what the run reported, offered as the choice the CLI
   * would have asked for in a terminal.
   *
   * The registry says what an action reports and what a tick means (`pick`), so this
   * one block serves every feature: `hot` and `tokens-hot` tick contracts into
   * `--target`, `mints` ticks selector rows into `--select`, `snipe` names one token
   * id, and a feature that reports contracts without a target of its own —
   * `volume-sweep`, a site scan, `drop-uri` — carries the tick to a feature that has
   * one. Nothing here invents a field: the plan names a field the CLI already reads,
   * or names the action that does.
   */
  function reportPicker(action) {
    const plan = VM.pickPlan(action);
    const rows = state.reported.rows;
    if (!plan || !rows.length) return null;

    const kind = plan.kind;
    const noun =
      kind === "selector" ? "selector" : kind === "tokenId" ? "token" : kind === "phase" ? "phase" : "contract";
    // A `--chains ink,robinhood` run prints one table per chain and numbers its menu
    // across all of them; the picker has to hold every row or the later chains are
    // simply not targetable here.
    const chains = [...new Set(rows.map((r) => r.chain).filter(Boolean))];
    const multi = chains.length > 1;
    const box = el("div", "report-pick");
    const head = el("div", "rp-head");
    const title =
      kind === "selector"
        ? "mint which selectors?"
        : kind === "tokenId"
          ? "which token?"
          : kind === "phase"
            ? "mint from which phase?"
            : plan.then
            ? "work on which of these?"
            : "target which contracts?";
    head.appendChild(el("span", "rp-title", title));
    if (chains.length) head.appendChild(el("span", "rp-chain", multi ? `${chains.length} chains` : chains[0]));
    head.appendChild(
      el(
        "span",
        "rp-note",
        plan.writes === "phase"
          ? `${rows.length} phase${rows.length === 1 ? "" : "s"} — tick the one to mint from; nothing is chosen for you`
          : plan.writes === "select"
          ? `${rows.length} selector${rows.length === 1 ? "" : "s"} — tick one or more, each is minted in turn`
          : plan.writes === "tokenId"
            ? `${rows.length} token${rows.length === 1 ? "" : "s"} — tick one, a snipe takes one id`
            : plan.writes
              ? `${rows.length} reported — tick one or more, they run in order`
              : `${rows.length} reported — tick one or more, then choose where to use them`
      )
    )
    // How long ago this table was taken, because a pick no longer re-validates the
    // row against a fresh scan (see docs/tui-flow.md §9) — the age is the thing that
    // tells an operator whether the row is still worth trusting.
    if (rows.length && state.reported.at) {
      head.appendChild(el("span", "rp-age", ` · scanned ${VM.fmtDuration(Date.now() - state.reported.at)} ago`));
    }
    // Five rows that all read "unknown · cap ? · no wallet" should say it once, not
    // five times: the repetition is what pushed the names out of the row.
    const sameCost = new Set(rows.map((r) => r.cost || "")).size === 1;
    const sameLimit = new Set(rows.map((r) => r.limit || "")).size === 1;
    box.appendChild(head);
    if (kind === "contract" && sameCost && sameLimit && (rows[0].cost || rows[0].limit)) {
      box.appendChild(el("div", "rp-shared", `every row: ${[rows[0].cost, rows[0].limit].filter(Boolean).join(" · ")}`));
    }

    let shownChain = null;
    for (const row of rows) {
      const key = keyFor(kind, row);
      if (multi && row.chain && row.chain !== shownChain) {
        shownChain = row.chain;
        box.appendChild(el("div", "rp-group", row.chainId ? `${row.chain} (${row.chainId})` : row.chain));
      }
      const item = el("button", "rp-row pick");
      item.type = "button";
      item.dataset.rank = String(row.rank);
      item.dataset.key = key;
      if (row.address) item.dataset.address = row.address;
      item.title = describeRow(kind, row);
      const on = state.picked.has(key);
      item.classList.toggle("on", on);
      if (kind === "phase" && !row.usable) {
        // Dimmed, not hidden, and tinted without touching the stylesheet: the row says
        // why in words, and a CSS rule added from a script is one more thing a theme
        // can lose.
        item.style.opacity = "0.55";
        item.title = `${describeRow(kind, row)}\ncan't mint right now`;
      }
      item.setAttribute("aria-pressed", on ? "true" : "false");
      item.setAttribute("aria-label", describeRow(kind, row).replace(/\n/g, " · "));

      item.appendChild(el("span", "rp-rank", String(row.rank).padStart(2, "0")));
      const who = el("span", "rp-who");
      if (kind === "contract") {
        who.appendChild(el("span", "rp-addr", shortAddress(row.address)));
        if (row.name) who.appendChild(el("span", "rp-name", row.name));
      } else if (kind === "selector") {
        who.appendChild(el("span", "rp-addr", row.selector));
        who.appendChild(el("span", "rp-name", row.signature || ""));
      } else if (kind === "phase") {
        who.appendChild(el("span", "rp-addr", `phase ${row.index}`));
        if (row.name) who.appendChild(el("span", "rp-name", row.name));
      } else {
        who.appendChild(el("span", "rp-addr", `#${row.tokenId}`));
        if (row.name) who.appendChild(el("span", "rp-name", row.name));
      }
      item.appendChild(who);
      const meta =
        kind === "phase"
          ? [row.status, row.price].filter(Boolean).join(" · ")
          : kind === "selector"
          ? (row.cols || []).slice(1, 4).filter(Boolean).join(" · ")
          : kind === "tokenId"
            ? ""
            : [
                row.count != null ? `${row.count} ${row.count === 1 ? "buyer" : "buyers"}` : "",
                row.minters ? `${row.minters} ${row.minters === 1 ? "minter" : "minters"}` : "",
                sameCost ? "" : row.cost || "",
                sameLimit ? "" : row.limit || "",
              ]
                .filter(Boolean)
                .join(" · ");
      if (meta) item.appendChild(el("span", "rp-meta", meta));

      item.addEventListener("click", () => {
        // A field that takes one value cannot hold two, so a second tick replaces the
        // first and says so, rather than quietly joining ids the CLI cannot parse.
        if (state.picked.has(key)) state.picked.delete(key);
        else if (plan.writes && plan.many === false) state.picked = new Set([key]);
        else state.picked.add(key);
        state.awaitingTarget = null;
        paintRunNote();
        if (plan.writes) writePicks(plan, rows);
        paintPick();
        refresh();
      });
      box.appendChild(item);
    }

    const bar = el("div", "rp-bar");
    const all = el("button", "btn tiny", "all");
    all.type = "button";
    all.addEventListener("click", () => {
      state.picked = new Set(plan.writes && plan.many === false ? rows.slice(0, 1).map((r) => keyFor(kind, r)) : rows.map((r) => keyFor(kind, r)));
      state.awaitingTarget = null;
      paintRunNote();
      if (plan.writes) writePicks(plan, rows);
      paintPick();
      refresh();
    });
    const none = el("button", "btn tiny", "none");
    none.type = "button";
    none.addEventListener("click", () => {
      state.picked.clear();
      state.awaitingTarget = null;
      paintRunNote();
      if (plan.writes) writePicks(plan, rows);
      paintPick();
      refresh();
    });
    bar.appendChild(all);
    bar.appendChild(none);
    bar.appendChild(el("span", "rp-count", state.picked.size ? `${state.picked.size} picked` : "none picked"));

    const primary = VM.pickPrimary(action);
    // The hand-off button, wherever the bar wants it: carried first for a scanner whose
    // own field re-derives its rows, second for one that can act on the address.
    const carryEl = (destId) => {
      const destAction = state.actions.find((a) => a.id === destId);
      const destName = destAction ? destAction.label.replace(/ — .*$/, "") : destId;
      const c = el("button", "btn tiny rp-go", carryLabel(destName, state.picked.size));
      c.type = "button";
      c.disabled = !state.picked.size;
      c.title = `Start ${destName} on the picked contract — that feature's own rails, no re-scan.`;
      c.addEventListener("click", () => {
        if (state.running) return;
        handOff(destId);
      });
      return c;
    };
    const actHereEl = () => {
      // The pick is a CONTRACT, not a command. Nothing is spawned and nothing is
      // re-scanned: the main process imports `--hot`'s own post-report probe
      // (`probePickedContracts`) and runs it on the addresses ticked here, so the
      // console says `probing 0x…` and the screen and simulation happen under it
      // (§16). A terminal does the same thing by continuing after its report.
      const go = el("button", "btn tiny rp-go", pickButtonLabel(plan, state.picked.size));
      go.type = "button";
      go.disabled = !state.picked.size;
      go.title = "Probe the picked contract here — no command, no re-scan.";
      go.addEventListener("click", () => {
        if (state.running) return;
        const rows = state.reported.rows.filter((r) => state.picked.has(keyFor(plan.kind, r)));
        const addresses = plan.kind === "contract" ? rows.map((r) => r.address).filter(Boolean) : null;
        if (action.canSend) beginHold(null, addresses);
        else void run(false, addresses);
      });
      return go;
    };
    if (primary && primary.kind === "fill" && primary.dest) {
      // The registry named this press primary (`pick.primary`): act here, offer the
      // hand-off second. Hiding the in-place press behind the hand-off was right while
      // filling the field re-ranked the market; that stopped being true in §15.
      bar.appendChild(actHereEl());
      bar.appendChild(carryEl(primary.dest));
    } else if (primary && primary.kind === "carry" && primary.alsoFills) {
      // A scanner whose own field re-derives its rows. The ticks carry to the
      // destination that starts from an address (`--mints 0x…`). The in-place press is
      // still here, said plainly and second, for anyone who wants the flag itself.
      bar.appendChild(carryEl(primary.dest));
      const fill = el("button", "btn tiny rp-fill", `fill ${plan.writes} ›`);
      fill.type = "button";
      fill.disabled = !state.picked.size;
      fill.title = "Put the picks in this feature's own field and press its Run.";
      fill.addEventListener("click", () => {
        if (state.running) return;
        if (action.canSend) beginHold(null);
        else void run();
      });
      bar.appendChild(fill);
    } else if (plan.writes) {
      // The menu's own answer. It writes nothing new into the form — the ticks
      // already did — it presses the press, so a pick is one click away from the
      // run the way a terminal menu is. For an action that can spend this drives
      // the same bar, and therefore the same 400 ms hold, so the deliberate-act
      // gesture is not bypassed by a shortcut living beside it.
      const go = el("button", "btn tiny rp-go", pickButtonLabel(plan, state.picked.size));
      go.type = "button";
      go.disabled = !state.picked.size;
      go.addEventListener("click", () => {
        if (state.running) return;
        if (action.canSend) beginHold(null);
        else void run();
      });
      bar.appendChild(go);
    } else if (plan.then && plan.then.length) {
      // No target of its own: carry the pick to the feature that has one. The list
      // is the registry's, so a destination that does not exist cannot be offered.
      const dest = el("select", "rp-dest");
      for (const id of plan.then) {
        const target = state.actions.find((a) => a.id === id);
        if (!target) continue;
        const opt = el("option", null, target.label.replace(/ — .*$/, ""));
        opt.value = id;
        dest.appendChild(opt);
      }
      const go = el("button", "btn tiny rp-go", "use in ›");
      go.type = "button";
      go.disabled = !state.picked.size;
      go.addEventListener("click", () => handOff(dest.value));
      bar.appendChild(dest);
      bar.appendChild(go);
    }
    box.appendChild(bar);
    return box;
  }

  /** The key a row is picked by: an address, a rank, or a token id. */
  function keyFor(kind, row) {
    if (kind === "selector") return String(row.rank);
    if (kind === "tokenId") return String(row.tokenId);
    if (kind === "phase") return String(row.index);
    return String(row.address || "").toLowerCase();
  }

  function describeRow(kind, row) {
    if (kind === "selector") return `selector ${row.selector}\n${(row.cols || []).join(" · ")}`;
    if (kind === "phase") return `phase ${row.index} · ${row.name}\n${row.status}`;
    if (kind === "tokenId") return `token ${row.tokenId}\n${row.name || ""}`;
    return `${row.address}\nrank ${row.rank}${row.name ? ` · ${row.name}` : ""}${row.type ? ` · ${row.type}` : ""}`;
  }

  /**
   * The carry button's words. One function, because the bar is painted twice — once
   * when it is built, once on every tick — and two spellings of the same press is
   * how a button ends up describing something it no longer does.
   */
  function carryLabel(destName, n) {
    return n ? `probe ${n} in ${destName} ›` : `probe in ${destName} ›`;
  }

  function pickButtonLabel(plan, n) {
    if (!n) return "pick at least one";
    if (plan.writes === "select") return `mint ${n} selector${n === 1 ? "" : "s"} ›`;
    if (plan.writes === "tokenId") return "snipe this token ›";
    if (plan.writes === "phase") return n === 1 ? "mint this phase ›" : `mint ${n} phases ›`;
    return `target ${n} contract${n === 1 ? "" : "s"} ›`;
  }

  /** Write the ticks into the field the plan names, in the report's own order. */
  function writePicks(plan, rows) {
    const picked = rows.filter((r) => state.picked.has(keyFor(plan.kind, r)));
    let value = "";
    if (plan.writes === "target") value = picked.map((r) => r.address).filter(Boolean).join(",");
    else if (plan.writes === "select") value = picked.map((r) => r.rank).join(",");
    else if (plan.writes === "tokenId") value = picked.length ? String(picked[picked.length - 1].tokenId) : "";
    // A phase is named by its number in the report, which is what --phase takes.
    else if (plan.writes === "phase") value = picked.length ? String(picked[picked.length - 1].index) : "";
    state.values[plan.writes] = value;
    state.touched.add(plan.writes);
    return value;
  }

  /**
   * Carry the picked rows to another action and prefill what it can read.
   *
   * Selector ranks are not carried: they number one table, and the destination
   * ranks its own. Writing them across would be a control that produces an argv the
   * CLI rejects, or worse, one it accepts and means something else by.
   */
  function handOff(destId) {
    const dest = state.actions.find((a) => a.id === destId);
    if (!dest) return;
    const plan = VM.pickPlan(state.selected);
    const rows = state.reported.rows.filter((r) => state.picked.has(keyFor(plan.kind, r)));
    if (!rows.length) {
      toast("Tick a row first — nothing was carried.", "warn", "not yet");
      return;
    }
    const from = state.selected;
    const chain = state.values.chain || "";
    // What the destination can RECEIVE, which is a different question from what it
    // reports: `mints` reports selectors but receives a contract in its target.
    const takes = VM.pickTarget(dest);
    const carried = [];
    let dropped = 0;
    selectAction(dest);
    if (takes) {
      let value = "";
      if (takes.kind === "tokenId") {
        const ids = rows.map((r) => r.tokenId).filter(Boolean);
        value = takes.many ? ids.join(",") : String(ids[0] ?? "");
        dropped = takes.many ? 0 : Math.max(0, ids.length - 1);
      } else {
        const addrs = rows.map((r) => r.address).filter(Boolean);
        value = takes.many ? addrs.join(",") : addrs.slice(0, 1).join(",");
        dropped = takes.many ? 0 : Math.max(0, addrs.length - 1);
      }
      if (value) {
        state.values[takes.field] = value;
        state.touched.add(takes.field);
        carried.push(takes.field);
      }
    }
    if (chain && (dest.fields || []).some((f) => f.key === "chain")) {
      state.values.chain = chain;
      state.touched.add("chain");
    }
    renderForm();
    refresh();
    const what = carried.length ? `carried ${carried.join(", ")}` : "carried no value — this action takes none";
    toast(
      `${rows.length} row${rows.length === 1 ? "" : "s"} into ${dest.label.replace(/ — .*$/, "")}: ${what}` +
        (dropped ? ` — ${dropped} left behind, it takes one` : "") +
        ".",
      dropped ? "warn" : "ok",
      "carried"
    );
    appendLine(
      "out",
      `  picked from ${from.label.replace(/ — .*$/, "")}: ` +
        rows.map((r) => describeRow(plan.kind, r).split("\n")[0]).join(", ")
    );
  }

  function shortAddress(address) {
    return address.length > 12 ? `${address.slice(0, 6)}…${address.slice(-4)}` : address;
  }

  // A report lives beside the form, not inside it: picking a rank changes the
  // value, not the shape of the sheet, so the picker is repainted in place
  // rather than rebuilt (rebuilding would drop the caret in the target field).
  function paintPick() {
    // Reached through the form, not by id: the field's id is built from its key, so
    // a literal "f-target" would be a name the markup has never seen.
    const plan = VM.pickPlan(state.selected);
    if (plan && plan.writes) {
      const input = $("form").querySelector(`.field[data-key="${plan.writes}"] input, .field[data-key="${plan.writes}"] textarea`);
      const value = state.values[plan.writes];
      if (input && typeof value === "string" && input.value !== value) input.value = value;
    }
    for (const row of document.querySelectorAll(".rp-row")) {
      const on = row.classList.contains("pick") && state.picked.has(String(row.dataset.key || ""));
      row.classList.toggle("on", on);
      if (row.classList.contains("pick")) row.setAttribute("aria-pressed", on ? "true" : "false");
    }
    const count = document.querySelector(".rp-count");
    if (count) {
      count.textContent = state.picked.size ? `${state.picked.size} picked` : "none picked";
    }
    // The button says what the press will do, in the same words the terminal menu
    // counts in, and cannot be pressed on an empty pick.
    const go = document.querySelector(".report-pick .rp-go");
    if (go && plan) {
      const n = state.picked.size;
      const primary = VM.pickPrimary(state.selected);
      if (plan.writes && primary && primary.kind === "carry") {
        // The press carries to the action that starts from an address; it does not
        // re-run this scanner, so it must not be labelled as if it did.
        const destAction = state.actions.find((a) => a.id === primary.dest);
        go.textContent = carryLabel(destAction ? destAction.label.replace(/ — .*$/, "") : primary.dest, n);
      } else if (plan.writes) {
        go.textContent = pickButtonLabel(plan, n);
      }
      go.disabled = !n;
      const fill = document.querySelector(".report-pick .rp-fill");
      if (fill) fill.disabled = !n;
    }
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
    paintPlan();
    paintTrigger();
    $("run").disabled = state.running;
    $("run").classList.toggle("needs", !VM.isReady(action, state.values));
    // The press says what it is: a hold when it can spend, a click when it cannot.
    $("run").dataset.canSend = action.canSend ? "1" : "0";
    $("run").classList.toggle("spends", !!action.canSend);
    paintRunLabel();
    $("hazard").hidden = !action.canSend;
    paintRunNote();
    paintArgv(previewArgv(action));
  }

  /**
   * The sentence under the trigger control: what this choice does, in the operator's
   * terms — including the ceiling a market-cap target implies, so nobody has to hold
   * the 5% in their head while deciding.
   */
  function paintTrigger() {
    const facts = state.selected ? VM.triggerFacts(state.selected, state.values) : null;
    for (const node of document.querySelectorAll(".trigger-fact")) {
      node.textContent = "";
      if (!facts) continue;
      node.classList.toggle("waiting", facts.waiting);
      node.appendChild(el("span", "tf-mark", facts.waiting ? "◷" : "▶"));
      node.appendChild(el("span", "tf-text", facts.verdict));
      if (facts.deadline) node.appendChild(el("span", "tf-deadline", facts.deadline));
    }
  }

  /** Paint `minter …` with flags, values, addresses and numbers coloured. */
  function paintArgv(argv) {
    const code = $("argv-preview");
    code.textContent = "";
    for (const seg of VM.argvSegments(argv)) {
      const span = el("span", seg.cls, seg.text);
      code.appendChild(span);
      code.appendChild(document.createTextNode(" "));
    }
    const plain = VM.formatArgv(argv);
    code.parentNode.title = plain;
    code.title = plain;
  }

  /**
   * A preview for the operator's eye. The main process builds the real argv with
   * buildArgv; if the two ever disagree, its refusal is what they see.
   */
  function previewArgv(action) {
    const values = VM.collect(action, state.values);
    const argv = [];
    // The tokens a field contributes come from the view model, which is the same
    // rule `buildArgv` applies in the main process — a choice contributes `--wait`
    // or nothing at all, and the preview cannot disagree with the run about that.
    for (const field of VM.visibleFields(action, values)) {
      for (const token of VM.argvFor(field, values)) argv.push(token);
    }
    // The flag travels with the action from the registry (actionsWithFlags). Keeping a
    // copy of the table here is how `tokens-ape` came to preview as `minter --chain ink`.
    if (action.commandFlag) argv.unshift(action.commandFlag);
    return argv;
  }

  // ── the docket's total ─────────────────────────────────────────────────────
  //
  // The numbers a run commits to, above the command line and the press. Derived
  // in the view model (and tested against the CLI's own price parser), shown only
  // where they are knowable: an unparseable spec leaves the cell blank rather than
  // printing a number nobody can stand behind.

  /** The instrument's readouts. Cheap to repaint, so they are always current. */
  /**
   * Which build this is.
   *
   * The strip's build cell was a literal in index.html, so it read `v1.7.14` whether
   * the window was the commit that added this comment or a copy from last month — and
   * a pull plus `--update` left it identical, which made "is my update live?" a
   * question with no answer on screen. Now it is the program's own answer: version and
   * the commit it was built from, with the full line (and the path it runs from) in the
   * tooltip. A bridge without `identity` (an older build) leaves the cell saying just
   * the installed version rather than nothing.
   */
  // A cell that cannot answer must say so. The shipped literal `v1.7.14` and a build
  // that could not read its own commit look identical on screen, which is how "the
  // window did not change" survived three fixes: the page and the preload it talks to
  // are separate files, and the old ones still draw a working window — every button
  // there, every action running, the version cell reading exactly what index.html was
  // shipped with. So: no bridge, or no commit, is printed, not swallowed.
  async function paintIdentity() {
    const node = $("st-version");
    if (!node) return;
    if (!api || !api.identity) {
      node.textContent = `${node.textContent}+no-bridge`;
      node.title = "this page cannot reach the program — the window in dist/ is older than its sources. Run: minter --update";
      node.dataset.commit = "no-bridge";
      return;
    }
    try {
      const id = await api.identity();
      if (!id) {
        node.textContent = `${node.textContent}+no-bridge`;
        node.dataset.commit = "no-bridge";
        return;
      }
      node.textContent = id.stamp || `v${id.version}`;
      node.title = `minter ${id.stamp || `v${id.version}`}${id.commit && id.commit !== "unknown" ? ` · commit ${id.commit}` : ""}${id.cliPath ? `\n${id.cliPath}` : ""}`;
      node.dataset.commit = id.commit || "unknown";
    } catch (e) {
      /* the cell keeps the version it was shipped with; a label is not worth a crash */
    }
  }

  /** Silence worth remarking on. A scan legitimately prints nothing while it pages. */
  const QUIET_AFTER_MS = 20_000;

  function paintStrip() {
    const action = state.selected;
    const plan = state.plan;
    const walletCount = state.wallet && state.wallet.wallet ? state.wallet.wallet.walletCount : null;

    $("st-action").textContent = action ? action.id : "—";
    $("st-chain").textContent = (state.values.chain && String(state.values.chain)) || "—";

    const held = state.wallet.held;
    $("st-wallet").textContent = held ? (walletCount ? `${walletCount} unlocked` : "unlocked") : "locked";
    $("st-wallet").className = "v" + (held ? " ok" : "");

    const mode = action ? (action.canSend ? "can spend" : "read-only") : "—";
    $("st-mode").textContent = mode;
    $("st-mode").className = "v" + (action && action.canSend ? " hazard" : "");

    $("st-clock").textContent = clockText(plan);
    $("st-clock").className = "v" + (clockDue(plan) ? " hazard" : "");
    // A run that has printed nothing for a while is the one thing the window could
    // not say before: a 15m scan on a slow RPC is 20-100s of silence and looked
    // exactly like a hang. Stop works (SIGTERM, exit 143), so say so and point at it.
    const quietMs = state.running ? Date.now() - (state.lastLineAt || state.startedAt) : 0;
    $("st-run").textContent = state.running
      ? `running ${VM.fmtDuration(Date.now() - state.startedAt)}` +
        (quietMs >= QUIET_AFTER_MS ? ` · no output for ${VM.fmtDuration(quietMs)}` : "")
      : state.lastExitWord || "idle";
    $("st-run").className =
      "v" + (state.running ? " busy" : state.lastExit === 0 ? " ok" : state.lastExit ? " hazard" : "");
  }

  function paintPlan() {
    const action = state.selected;
    const host = $("plan");
    // The readouts are about the machine, not about the total: an action with
    // nothing to price still has a name, a chain, a wallet and a clock, and the
    // strip was left showing dashes for every screen that had no figures.
    paintStrip();
    if (!action) {
      host.hidden = true;
      return;
    }
    const walletCount = state.wallet && state.wallet.wallet ? state.wallet.wallet.walletCount : null;
    const plan = VM.planTotals(state.values, walletCount);
    state.plan = plan;

    const show = plan.tokens != null || plan.capText != null || plan.firesText != null;
    host.hidden = !show;
    if (!show) return;

    // A cell with nothing to say is not drawn with a dash in it: the total line
    // shows what is known, and silence is the honest way to show the rest.
    $("cell-tokens").hidden = plan.tokens == null;
    $("plan-tokens").textContent = plan.tokens == null ? "" : String(plan.tokens);

    const walletText = plan.wallets == null ? (plan.walletLabel || "") : String(plan.wallets);
    $("cell-wallets").hidden = !walletText;
    $("plan-wallets").textContent = walletText;

    $("cell-cap").hidden = !plan.capText;
    $("plan-cap").textContent = plan.capText || "";
    $("plan-cap-unit").textContent = plan.capUnitText || "";
    $("cell-fires").hidden = !plan.firesText;
    paintClock();
  }

  /** The countdown, and the hairline that shows how much of the wait is spent. */
  /**
   * The one number in the window that has to stay true second by second. Both the
   * totals cell and the strip readout come from here, so they cannot disagree.
   */
  function clockText(plan) {
    if (!plan || !plan.firesText) return "—";
    if (state.fired && plan.fireAt) return "fired";
    if (plan.whenOpen) return "when it opens";
    const span = plan.fireAt ? plan.fireAt.getTime() - Date.now() : null;
    return span == null ? "—" : VM.fmtCountdown(span);
  }

  function clockDue(plan) {
    if (!plan || !plan.fireAt || state.fired) return false;
    return plan.fireAt.getTime() - Date.now() <= 0;
  }

  function paintClock() {
    const plan = state.plan;
    if (!plan) return;
    const cell = $("plan-fires");
    const bar = $("plan-bar");
    $("st-clock").textContent = clockText(plan);
    $("st-clock").className = "v" + (clockDue(plan) ? " hazard" : "");
    if (!plan.firesText || state.fired) {
      cell.textContent = clockText(plan);
      cell.classList.remove("due");
      bar.hidden = true;
      return;
    }
    // Recomputed here, not read from the last paint: this is the one number in the
    // window that has to stay true second by second.
    const span = plan.fireAt ? plan.fireAt.getTime() - Date.now() : null;
    if (state.fired && plan.fireAt) {
      // The run this clock described is over: say so instead of ticking on.
      cell.textContent = "fired";
      cell.classList.remove("due");
      bar.hidden = true;
      return;
    }
    cell.textContent = clockText(plan);
    cell.classList.toggle("due", clockDue(plan));

    const armed = state.armedAt;
    if (plan.fireAt && Number.isFinite(span) && armed && plan.fireAt.getTime() > armed) {
      const fraction = Math.min(1, Math.max(0, (Date.now() - armed) / (plan.fireAt.getTime() - armed)));
      bar.hidden = false;
      bar.firstElementChild.style.width = `${Math.round(fraction * 100)}%`;
    } else {
      bar.hidden = true;
    }
  }

  // ── console ────────────────────────────────────────────────────────────────

  /** Hashes and addresses are the real content of a mint log: make them copyable. */
  const COPYABLE_RE = /(0x[0-9a-fA-F]{40,64})/;

  function appendCopyWithTokens(node, text, cls) {
    const parts = String(text).split(COPYABLE_RE);
    for (const part of parts) {
      if (!part) continue;
      if (COPYABLE_RE.test(part) && part.length >= 42) {
        const b = el("button", "tok", part);
        b.type = "button";
        b.title = "click to copy";
        b.addEventListener("click", () => copyText(part));
        if (cls) b.className = `tok ${cls}`;
        node.appendChild(b);
      } else {
        const s = document.createElement("span");
        if (cls) s.className = cls;
        s.textContent = part;
        node.appendChild(s);
      }
    }
  }

  function copyText(text) {
    // Say what was copied: "Copied." alone makes you check the clipboard.
    const short = text.length > 14 ? `${text.slice(0, 8)}…${text.slice(-4)}` : text;
    const done = () => toast(`${short} is on the clipboard.`, "done", "copied");
    if (navigator.clipboard && navigator.clipboard.writeText) {
      navigator.clipboard.writeText(text).then(done, () => fallbackCopy(text, done));
      return;
    }
    fallbackCopy(text, done);
  }

  function fallbackCopy(text, done) {
    const area = document.createElement("textarea");
    area.value = text;
    area.setAttribute("readonly", "");
    area.style.position = "fixed";
    area.style.opacity = "0";
    document.body.appendChild(area);
    area.select();
    let ok = false;
    try {
      ok = document.execCommand("copy");
    } catch (e) {
      ok = false;
    }
    area.remove();
    if (ok) done();
    else toast("The clipboard refused that.", "warn");
  }

  /** One output line as a node, unfiltered: the console and the previous-run fold share it. */
  function lineNode(stream, line) {
    const node = el("span", "ln");
    for (const seg of VM.ansiSegments(line)) {
      appendCopyWithTokens(node, seg.text, seg.cls);
    }
    if (stream === "err" && !node.querySelector("[class*='fg-']")) node.className = "ln err";
    return node;
  }

  function appendLine(stream, line) {
    if (state.filter && !VM.stripAnsi(line).toLowerCase().includes(state.filter.toLowerCase())) return;
    $("out").appendChild(lineNode(stream, line));
    $("out-empty").hidden = true;
    if (state.follow) $("out").scrollTop = $("out").scrollHeight;
  }

  /** The record gets stamped: what the run came to, in the row where it ended. */
  function appendStamp(text, ms, ok) {
    const row = el("div", "stamp" + (ok ? " ok" : " bad"));
    const left = el("span", "stamp-rule");
    const label = el("span", "stamp-text", ms == null ? text : `${text}, ${VM.fmtDuration(ms)}`);
    row.appendChild(left);
    row.appendChild(label);
    row.appendChild(el("span", "stamp-rule"));
    $("out").appendChild(row);
    $("out-empty").hidden = true;
  }

  function matchingLines() {
    if (!state.filter) return null;
    const needle = state.filter.toLowerCase();
    return state.lines.filter((l) => VM.stripAnsi(l.line).toLowerCase().includes(needle)).length;
  }

  function paintLineCount() {
    const total = state.lines.length;
    const shown = matchingLines();
    $("stat-lines").textContent =
      shown == null ? `${total} line${total === 1 ? "" : "s"}` : `${shown} of ${total} lines`;
  }

  /**
   * The run before this one, folded. Collapsed by default: it is context, not the
   * thing being watched. Its lines are kept out of `state.lines` so the Table tab
   * and Copy describe one run rather than two spliced together.
   */
  function paintPrevRun() {
    const prev = state.prev;
    if (!prev || !prev.lines.length) return;
    const fold = el("details", "prev-run");
    const cmd = prev.command ? ` · ${prev.command}` : prev.argv && prev.argv.length ? ` · minter ${prev.argv.join(" ")}` : "";
    fold.appendChild(
      el("summary", "prev-sum", `previous run · ${prev.lines.length} line${prev.lines.length === 1 ? "" : "s"}${cmd}`)
    );
    const body = el("div", "prev-body");
    for (const entry of prev.lines) body.appendChild(lineNode(entry.stream, entry.line));
    fold.appendChild(body);
    $("out").appendChild(fold);
    $("out-empty").hidden = true;
  }

  function rerenderConsole() {
    $("out").textContent = "";
    paintPrevRun();
    for (const entry of state.lines) appendLine(entry.stream, entry.line);
    $("out-empty").hidden = state.lines.length > 0;
    paintLineCount();
  }

  function renderTable() {
    const host = $("tablev");
    host.textContent = "";
    const table = VM.parseTable(state.lines.map((l) => l.line));
    if (!table) {
      host.appendChild(el("p", "dim", "No tabular output in this run."));
      return;
    }
    const meta = el(
      "div",
      "table-meta",
      `${table.rows.length} row${table.rows.length === 1 ? "" : "s"}, ${table.header.length} columns. Parsed from the raw output.`
    );
    host.appendChild(meta);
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
    // A table wider than its pane is not a table with fewer columns, and saying so is
    // the difference between "this is all there is" and "there is more to the right".
    // Measured after layout, because the answer depends on the pane's width.
    if (t.scrollWidth > host.clientWidth + 1) {
      meta.textContent += " Wider than this pane — scroll for the rest.";
      host.classList.add("over-wide");
    } else {
      host.classList.remove("over-wide");
    }
  }

  async function renderRuns() {
    const host = $("runs");
    host.textContent = "";
    const jobs = await api.listJobs();
    if (!jobs.length) {
      host.appendChild(el("p", "dim", "No runs yet."));
      return;
    }
    const longest = jobs.reduce((max, j) => Math.max(max, (j.endedAt ?? Date.now()) - j.startedAt), 1);
    for (const job of jobs) {
      const row = el("div", "run-row");
      const dur = (job.endedAt ?? Date.now()) - job.startedAt;
      const text = VM.exitWord(job.exitCode, job.stopRequested);
      const cls = job.exitCode === null ? "state-run" : job.stopRequested || job.exitCode === 0 ? "state-ok" : "state-bad";

      const head = el("div", "r-head");
      head.appendChild(el("span", cls, text));
      head.appendChild(el("span", "r-label", job.label.replace(/ — .*$/, "")));
      row.appendChild(head);
      row.appendChild(el("span", "r-time", VM.fmtAgo(Date.now() - (job.endedAt ?? job.startedAt))));

      const sub = el("div", "r-sub");
      const bar = el("span", "run-bar");
      const fill = el("i");
      fill.style.width = `${Math.max(6, Math.round((dur / longest) * 100))}%`;
      bar.appendChild(fill);
      sub.appendChild(bar);
      sub.appendChild(el("span", null, VM.fmtDuration(dur)));
      sub.appendChild(el("span", null, `${job.lineCount} lines`));
      if (job.walletUnlocked) sub.appendChild(el("span", null, "wallet"));
      row.appendChild(sub);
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
        setJobState(job.exitCode, job.stopRequested);
      });
      host.appendChild(row);
    }
    await renderHistory(host);
  }

  /**
   * Runs from before this window was open.
   *
   * The in-memory job list dies with the window; the ledger on disk does not. These
   * rows are read-only on purpose — the transcript is gone, so there is nothing to
   * replay, and pretending otherwise would be a click that does nothing. What is
   * kept is what a person asks afterwards: when, what, how it ended, and what it
   * minted. The command line is one click away.
   */
  async function renderHistory(host) {
    if (!api.runsHistory) return;
    let runs = [];
    try {
      runs = (await api.runsHistory(20)) || [];
    } catch (e) {
      return; // a first run, or a ledger that cannot be read: not an error here
    }
    if (!runs.length) return;

    const head = el("div", "r-head hist-head");
    head.appendChild(el("span", "r-label", "Earlier runs"));
    head.appendChild(el("span", "r-time", "from the local ledger"));
    host.appendChild(head);

    for (const run of runs) {
      const row = el("div", "run-row hist");
      const head2 = el("div", "r-head");
      const cls = run.exitCode === null ? "state-run" : run.exitCode === 0 ? "state-ok" : "state-bad";
      head2.appendChild(el("span", cls, run.exitCode === null ? "killed" : `exit ${run.exitCode}`));
      head2.appendChild(el("span", "r-label", run.action));
      row.appendChild(head2);
      row.appendChild(el("span", "r-time", VM.fmtAgo(Date.now() - run.startedAt)));

      const sub = el("div", "r-sub");
      sub.appendChild(el("span", null, VM.fmtDuration(run.endedAt - run.startedAt)));
      const o = run.outcome || null;
      if (o && typeof o.minted === "number") {
        // The one number worth reading at a glance: tokens, against the fleet size.
        sub.appendChild(el("span", null, o.wallets ? `${o.minted}/${o.wallets} minted` : `${o.minted} minted`));
      }
      if (o && typeof o.refused === "number" && o.refused > 0) {
        sub.appendChild(el("span", null, `${o.refused} refused`));
      }
      if (o && o.stopped) sub.appendChild(el("span", "dim", o.stopped));
      row.appendChild(sub);

      row.title = run.argv && run.argv.length ? VM.formatArgv(run.argv) : run.action;
      row.addEventListener("click", async () => {
        const cmd = run.argv && run.argv.length ? VM.formatArgv(run.argv) : run.action;
        try {
          await navigator.clipboard.writeText(cmd);
          toast("Command copied. The transcript of that run is not kept.", "ok");
        } catch (e) {
          toast("The clipboard refused the write.", "bad");
        }
      });
      host.appendChild(row);
    }
  }

  function setJobState(exitCode, stopRequested) {
    const node = $("job-state");
    const word = VM.exitWord(exitCode, stopRequested);
    node.className = "job-state" + (exitCode === null ? "" : stopRequested || exitCode === 0 ? " ok" : " bad");
    node.textContent = word === "running" ? "running" : word === "ok" ? "exit 0" : word;
  }

  /** The Preflight button appears only where a run could be priced. */
  function paintPreflightButton() {
    const btn = $("preflight-btn");
    if (!btn) return;
    btn.hidden = !(state.selected && state.selected.events);
  }

  // ── fleet panel ────────────────────────────────────────────────────────────

  /** Coalesce repaints: an event stream can arrive faster than a frame. */
  function scheduleFleetPaint() {
    fleet.dirty = true;
    if (fleet.timer) return;
    fleet.timer = setTimeout(() => {
      fleet.timer = null;
      if (fleet.dirty) paintFleet();
    }, 120);
  }

  function resetFleet() {
    fleet.state = MinterFleet.createState();
    fleet.dirty = true;
    paintFleet();
  }

  function paintFleet() {
    fleet.dirty = false;
    const host = $("fleetv");
    if (!host) return;
    host.textContent = "";
    const state = fleet.state;
    const has = state.started && state.order.length > 0;
    // The tab appears with the run that can fill it, so the window never offers a
    // panel that would be permanently empty.
    const tab = $("tab-fleet");
    if (tab) tab.hidden = !has;
    if (!has) {
      host.hidden = true;
      return;
    }

    const head = el("div", "fleet-head");
    head.appendChild(el("span", "fleet-title", MinterFleet.headline(state)));
    const meta = [];
    if (state.parallel) meta.push(`${state.parallel} at a time`);
    if (state.dryRun) meta.push("dry run");
    if (state.budgetMs) meta.push(`budget ${Math.round(state.budgetMs / 1000)}s`);
    if (state.elapsedMs != null) meta.push(`${(state.elapsedMs / 1000).toFixed(1)}s`);
    if (meta.length) head.appendChild(el("span", "fleet-meta", meta.join(" · ")));
    host.appendChild(head);

    const table = el("table", "fleet-table");
    const thead = el("thead");
    const hr = el("tr");
    for (const label of ["Wallet", "State", "Mints", "Token", "Block", "Why"]) hr.appendChild(el("th", "", label));
    thead.appendChild(hr);
    table.appendChild(thead);
    const tbody = el("tbody");
    for (const row of MinterFleet.rows(state)) {
      const tr = el("tr", `fleet-row ${MinterFleet.stateLevel(row.state)}`.trim());
      const wallet = el("td", "mono", MinterFleet.shortAddress(row.address));
      wallet.title = row.address;
      tr.appendChild(wallet);
      const chip = el("td");
      chip.appendChild(el("span", `chip ${MinterFleet.stateLevel(row.state)}`.trim(), row.state));
      tr.appendChild(chip);
      tr.appendChild(el("td", "num", `${row.minted}/${row.goal}`));
      tr.appendChild(el("td", "mono", MinterFleet.tokenLabel(row) || "—"));
      tr.appendChild(el("td", "mono", MinterFleet.blockLabel(row) || "—"));
      const why = row.reason || (row.notes.length ? row.notes[row.notes.length - 1] : "");
      const whyCell = el("td", "dim", why || "");
      whyCell.title = row.notes.join("\n");
      tr.appendChild(whyCell);
      tbody.appendChild(tr);
    }
    table.appendChild(tbody);
    host.appendChild(table);
    host.hidden = false;
  }

  /** Feed one line to the fleet reducer. Returns true when it was an event. */
  function absorbRunEvent(line) {
    const event = MinterFleet.parseEvent(line);
    if (!event) return false;
    MinterFleet.apply(fleet.state, event);
    scheduleFleetPaint();
    return true;
  }

  // ── preflight card ─────────────────────────────────────────────────────────

  function paintPreflight(report, wallets) {
    const host = $("preflight");
    if (!host) return;
    host.textContent = "";
    if (!report) {
      host.hidden = true;
      return;
    }
    const head = el("div", "preflight-head");
    head.appendChild(el("span", "preflight-title", report.ready ? "Ready to fire" : "Not ready to fire"));
    if (wallets && wallets.count != null) head.appendChild(el("span", "fleet-meta", `${wallets.count} wallet(s) loaded`));
    head.appendChild(el("button", "btn tiny", "dismiss"));
    head.querySelector("button").addEventListener("click", () => {
      host.hidden = true;
    });
    host.appendChild(head);
    const list = el("ul", "preflight-lines");
    for (const line of report.lines || []) {
      const li = el("li", `preflight-line ${line.level}`.trim(), line.text);
      list.appendChild(li);
    }
    host.appendChild(list);
    host.hidden = false;
  }

  async function runPreflight() {
    const action = state.selected;
    if (!action || !action.events) return;
    if (!api.preflight) {
      // An older main process, or a test harness: say so instead of throwing.
      toast("this window cannot price a run — restart the app", "warn", "preflight");
      return;
    }
    const values = VM.collect(action, state.values);
    let res;
    try {
      res = await api.preflight(action.id, values);
    } catch (e) {
      toast(String(e && e.message ? e.message : e), "warn", "preflight failed");
      return;
    }
    if (!res || !res.ok) {
      toast((res && res.error) || "preflight failed", "warn", "preflight");
      return;
    }
    paintPreflight(res.report, res.wallets);
    // Only follow the card into the Fleet view when a run has actually populated
    // it; otherwise switching would hide the console for an empty pane.
    if (fleet.state.started) setView("fleet");
  }

  function setView(view) {
    state.view = view;
    document.querySelector("main").classList.toggle("table-mode", view === "table");
    $("out").hidden = view !== "console";
    $("tablev").hidden = view !== "table";
    $("runs").hidden = view !== "runs";
    if ($("fleetv")) $("fleetv").hidden = view !== "fleet" || !fleet.state.started;
    $("out-empty").hidden = view !== "console" || state.lines.length > 0;
    for (const tab of document.querySelectorAll(".tab")) {
      const on = tab.dataset.view === view;
      tab.classList.toggle("on", on);
      tab.setAttribute("aria-selected", on ? "true" : "false");
    }
    if (view === "table") renderTable();
    if (view === "runs") void renderRuns();
    if (view === "fleet") paintFleet();
  }

  // ── wallet ─────────────────────────────────────────────────────────────────

  function closeWalletPop() {
    const pop = $("wallet-pop");
    if (pop.hidden) return;
    pop.hidden = true;
    $("wallet-chip").focus();
  }

  /**
   * Open the passphrase popover under the cell that owns it, not in a corner of the
   * window: a panel that appears away from its handle makes you hunt for the
   * connection. Shared, because a run that stops at the locked wallet opens it
   * itself — that is where the user is asked for the key when the run needs one.
   */
  function openWalletPop() {
    const pop = $("wallet-pop");
    pop.hidden = false;
    const cell = $("wallet-chip").getBoundingClientRect();
    const left = Math.min(Math.max(8, cell.left), window.innerWidth - 340);
    pop.style.left = `${Math.round(left)}px`;
    pop.style.top = `${Math.round(cell.bottom + 6)}px`;
    $("pass").focus();
  }

  /**
   * The passphrase asked in the console after a run stopped at exit 3. It sits
   * below the run's own output, not in a popover under the strip: the operator is
   * looking at the console when the run ends, and the answer belongs right there.
   */
  function openWalletAsk(note = "") {
    $("wallet-ask").hidden = false;
    $("ask-note").textContent = note;
    $("ask-pass").value = "";
    $("ask-pass").focus();
  }

  function closeWalletAsk() {
    $("wallet-ask").hidden = true;
    $("ask-note").textContent = "";
    $("ask-pass").value = "";
  }

  function paintWallet() {
    // The strip cell is the readout and the handle at once, so there is no second
    // place for the wallet's state to disagree with itself.
    paintStrip();
    $("wallet-chip").classList.toggle("is-held", !!state.wallet.held);
    $("wallet-path").textContent = state.wallet.wallet ? state.wallet.wallet.path : "";
  }

  async function refreshWallet() {
    state.wallet = await api.walletState();
    paintWallet();
  }

  // ── layout ─────────────────────────────────────────────────────────────────
  //
  // Every vertical segment of the window is resizable: drag the grab strip between
  // two panes, or focus it and use the arrow keys. Widths are remembered across
  // launches, and a double-click puts them back the way they were.
  //
  // The numbers live in pixels, not percentages, because the operator's intent is
  // "this list is this wide" — but nothing is allowed to crush the sheet between
  // the panes, so every change goes through one clamp.

  const LAYOUT_KEY = "minter.layout.v1";
  const RAIL_MIN = 168;
  const RAIL_MAX = 380;
  const CONSOLE_MIN = 300;
  const CENTER_MIN = 320;
  const RAIL_DEFAULT = 218;
  const CONSOLE_DEFAULT = 0.4;
  const CONSOLE_MIN_FRAC = 0.18;
  const CONSOLE_MAX_FRAC = 0.62;
  const SPLIT_STEP = 8;
  const SPLIT_BIG = 40;
  const GRAB_STRIPS = 14; // the two 7px splitters, which are always present

  // `intent` is what the operator asked for; `applied` is what the clamp allowed.
  // They are kept apart on purpose: shrinking the window must not quietly overwrite
  // the widths someone chose on a bigger screen.
  // `rail` is pixels because a list is a fixed thing; `consoleFrac` is a fraction of
  // the frame because the transcript should keep its share when the window changes
  // size instead of eating the sheet. `applied*` is what the clamp allowed — kept
  // apart from intent so a narrow window cannot rewrite what someone chose wide.
  const layout = { rail: null, consoleFrac: null, appliedRail: null, appliedConsole: null };

  const clampNum = (n, lo, hi) => Math.max(lo, Math.min(hi, n));

  function mainBox() {
    return document.querySelector("main");
  }

  function paneWidth(selector) {
    const el = document.querySelector(selector);
    return el ? Math.round(el.getBoundingClientRect().width) : null;
  }

  /** Clamp to what the window can hold and write the two track sizes. Never mutates intent. */
  function applyLayout(rail, consoleFrac) {
    const main = mainBox();
    if (!main) return;
    const total = main.clientWidth || 1;
    const railRoom = total - CONSOLE_MIN - CENTER_MIN - GRAB_STRIPS;
    const railW = clampNum(Math.round(rail), RAIL_MIN, Math.max(RAIL_MIN, Math.min(RAIL_MAX, railRoom)));
    const wanted = Math.round(total * clampNum(consoleFrac, CONSOLE_MIN_FRAC, CONSOLE_MAX_FRAC));
    const consoleRoom = total - railW - CENTER_MIN - GRAB_STRIPS;
    const consoleW = clampNum(
      wanted,
      Math.min(CONSOLE_MIN, Math.max(140, consoleRoom)),
      Math.max(CONSOLE_MIN, consoleRoom)
    );
    layout.appliedRail = railW;
    layout.appliedConsole = consoleW;
    main.style.setProperty("--rail-w", `${railW}px`);
    main.style.setProperty("--console-w", `${consoleW}px`);
    paintSplitterAria();
  }

  /** Set what the operator wants (console given in pixels), then show what fits. */
  function setLayout(rail, consolePx) {
    const total = mainBox() ? mainBox().clientWidth || 1 : 1;
    layout.rail = Math.round(rail);
    layout.consoleFrac = clampNum(consolePx / total, CONSOLE_MIN_FRAC, CONSOLE_MAX_FRAC);
    applyLayout(layout.rail, layout.consoleFrac);
  }

  function defaultLayout() {
    setLayout(RAIL_DEFAULT, Math.round((mainBox() ? mainBox().clientWidth : 1440) * CONSOLE_DEFAULT));
  }

  function saveLayout() {
    try {
      localStorage.setItem(
        LAYOUT_KEY,
        JSON.stringify({ rail: layout.rail, consoleFrac: Number(layout.consoleFrac.toFixed(4)) })
      );
    } catch {
      // A window that cannot remember its widths is still a working window.
    }
  }

  function loadLayout() {
    let saved = null;
    try {
      saved = JSON.parse(localStorage.getItem(LAYOUT_KEY) || "null");
    } catch {
      saved = null;
    }
    const total = mainBox() ? mainBox().clientWidth || 1440 : 1440;
    const rail = saved && Number.isFinite(saved.rail) ? saved.rail : (paneWidth(".sidebar") ?? RAIL_DEFAULT);
    // `console` in pixels is the old shape of this record; accept it and convert.
    const frac =
      saved && Number.isFinite(saved.consoleFrac)
        ? saved.consoleFrac
        : saved && Number.isFinite(saved.console)
          ? saved.console / total
          : CONSOLE_DEFAULT;
    layout.rail = Math.round(rail);
    layout.consoleFrac = clampNum(frac, CONSOLE_MIN_FRAC, CONSOLE_MAX_FRAC);
    applyLayout(layout.rail, layout.consoleFrac);
  }

  function paintSplitterAria() {
    const rail = $("split-rail");
    const cons = $("split-console");
    if (rail && layout.appliedRail != null) {
      rail.setAttribute("aria-valuenow", String(layout.appliedRail));
      rail.setAttribute("aria-valuemin", String(RAIL_MIN));
      rail.setAttribute("aria-valuemax", String(RAIL_MAX));
    }
    if (cons && layout.appliedConsole != null) {
      cons.setAttribute("aria-valuenow", String(layout.appliedConsole));
      cons.setAttribute("aria-valuemin", String(CONSOLE_MIN));
      cons.setAttribute(
        "aria-valuemax",
        String(Math.max(CONSOLE_MIN, (mainBox()?.clientWidth ?? 1440) - RAIL_MIN - CENTER_MIN - GRAB_STRIPS))
      );
    }
  }

  /** One splitter: drag, keyboard, double-click. `which` names the pane it sizes. */
  function wireSplitter(id, which) {
    const strip = $(id);
    const main = mainBox();
    if (!strip || !main) return;

    const setFrom = (px) => {
      if (which === "rail") setLayout(px, layout.appliedConsole);
      else setLayout(layout.appliedRail, px);
    };

    strip.addEventListener("pointerdown", (e) => {
      if (e.button !== 0) return;
      e.preventDefault();
      // The frame is measured once per drag: its width cannot change mid-drag, and a
      // fixed origin means the handle tracks the pointer even when the clamp bites.
      const rect = main.getBoundingClientRect();
      strip.setPointerCapture(e.pointerId);
      document.body.classList.add("resizing");
      const move = (ev) => {
        setFrom(which === "rail" ? ev.clientX - rect.left : rect.right - ev.clientX);
      };
      const end = () => {
        strip.removeEventListener("pointermove", move);
        strip.removeEventListener("pointerup", end);
        strip.removeEventListener("pointercancel", end);
        strip.removeEventListener("lostpointercapture", end);
        document.body.classList.remove("resizing");
        saveLayout();
      };
      strip.addEventListener("pointermove", move);
      strip.addEventListener("pointerup", end);
      strip.addEventListener("pointercancel", end);
      strip.addEventListener("lostpointercapture", end);
    });

    strip.addEventListener("dblclick", () => {
      defaultLayout();
      saveLayout();
      toast("Panes back to their default widths.", "ok");
    });

    strip.addEventListener("keydown", (e) => {
      const step = e.shiftKey ? SPLIT_BIG : SPLIT_STEP;
      const current = which === "rail" ? layout.appliedRail : layout.appliedConsole;
      let next = null;
      if (e.key === "ArrowLeft") next = which === "rail" ? current - step : current + step;
      else if (e.key === "ArrowRight") next = which === "rail" ? current + step : current - step;
      else if (e.key === "Home") next = 0;
      else if (e.key === "End") next = 100000;
      else if (e.key === "Enter" || e.key === " ") {
        e.preventDefault();
        defaultLayout();
        saveLayout();
        return;
      }
      if (next == null) return;
      e.preventDefault();
      setFrom(next);
      saveLayout();
    });
  }

  function initLayout() {
    loadLayout();
    wireSplitter("split-rail", "rail");
    wireSplitter("split-console", "console");
    // Keep the panes legal when the window itself changes size. The operator's
    // widths stay put; only the clamp moves.
    let raf = 0;
    window.addEventListener("resize", () => {
      if (raf) return;
      raf = requestAnimationFrame(() => {
        raf = 0;
        if (layout.rail == null) return;
        applyLayout(layout.rail, layout.consoleFrac);
      });
    });
  }

  // ── actions ────────────────────────────────────────────────────────────────

  const LAST_KEY = "minter.last-action.v1";

  /** The screen the operator was on, so the window opens where they left it. */
  function rememberAction(id) {
    try {
      localStorage.setItem(LAST_KEY, JSON.stringify({ id }));
    } catch (e) {
      /* a window that cannot remember is still a working window */
    }
  }

  function lastActionId() {
    try {
      const saved = JSON.parse(localStorage.getItem(LAST_KEY) || "null");
      return saved && typeof saved.id === "string" ? saved.id : null;
    } catch (e) {
      return null;
    }
  }

  function selectAction(action) {
    rememberAction(action.id);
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
    paintPreflightButton();
    const first = $("form").querySelector("input:not([type=checkbox]), select, textarea");
    if (first && first.focus) first.focus();
  }

  /**
   * The age of a report advances whether or not anything else repaints, so the label
   * is refreshed on its own rather than frozen at the moment the table was drawn.
   */
  function startAgeTick() {
    setInterval(() => {
      // Found by class: this span is created when a report arrives, so it has no id
      // for the markup to declare (and gui-app-assets holds every $("id") to that).
      const node = document.querySelector(".rp-age");
      if (!node || !state.reported.at) return;
      node.textContent = ` · scanned ${VM.fmtDuration(Date.now() - state.reported.at)} ago`;
    }, 15_000).unref?.();
  }

  function startTimer() {
    stopTimer();
    state.startedAt = Date.now();
    timer = setInterval(() => {
      const ms = Date.now() - state.startedAt;
      if (state.running) paintStrip();
      $("job-time").textContent = VM.fmtDuration(ms);
    }, 200);
  }

  function stopTimer() {
    if (timer) clearInterval(timer);
    timer = null;
  }

  /**
   * A press that spends money is a physical control, so it behaves like one: hold
   * it. 400 ms of continuous pressure — mouse or keyboard — and it actuates; let go
   * early and nothing happens. Read-only actions keep the plain click, because
   * ceremony on a lookup is just friction.
   */
  const HOLD_MS = 400;
  let holdTimer = null;
  let holdStart = 0;

  function beginHold(event, probeAddresses = null) {
    const action = state.selected;
    if (!action || !action.canSend || state.running) return;
    if (event && event.type === "keydown" && event.repeat) return;
    holdStart = Date.now();
    const fill = $("run").querySelector(".run-fill");
    $("run").classList.add("holding");
    $("run-label").textContent = "keep holding";
    const step = () => {
      const fraction = Math.min(1, (Date.now() - holdStart) / HOLD_MS);
      if (fill) fill.style.width = `${fraction * 100}%`;
      if (fraction < 1) holdTimer = requestAnimationFrame(step);
      else {
        cancelHold(true);
        void run(false, probeAddresses);
      }
    };
    holdTimer = requestAnimationFrame(step);
  }

  /**
   * What the press calls itself: it is a hold when it can spend, a plain word when
   * it only reads, and no instruction at all while a job is already live.
   */
  /**
   * The line under the press. Four states, said plainly: this spends, this spends
   * once the form is whole, this cannot spend at all, and this is already live.
   */
  function paintRunNote() {
    const action = state.selected;
    $("run-note").textContent = !action
      ? ""
      : state.running
        ? "a child process is live; stop it from the run readout"
        : !action.canSend
          ? "read-only, nothing is signed"
          : state.awaitingWallet
            ? "that run stopped at the locked wallet — type the passphrase in the console to re-run"
            : state.awaitingTarget
            ? `${state.awaitingTarget} row${state.awaitingTarget === 1 ? "" : "s"} reported — tick them in the menu under the form to act on them`
            : !state.wallet.held
              ? "can spend, wallet locked — the run does its reading first, then asks for the key"
              : VM.isReady(action, state.values)
                ? (VM.triggerFacts(action, state.values)?.waiting
                    ? "sends nothing until the trigger fires, then takes the one buy — no deadline, stop ends the wait"
                    : "this run can send a transaction; hold the bar to actuate")
                : "can spend — fill the marked fields and the hold will actuate it";
  }

  function paintRunLabel() {
    if (holdTimer) return;
    const run = $("run");
    // A wait is not a plain run: the press says so while a trigger is chosen, so
    // "snipe" is on the control the operator is holding, not only in the flags.
    const facts = state.selected ? VM.triggerFacts(state.selected, state.values) : null;
    $("run-label").textContent = state.running
      ? "running"
      : run.dataset.canSend === "1"
        ? (facts && facts.runLabel) || "hold to run"
        : "Run";
  }

  function cancelHold(completed) {
    if (holdTimer) cancelAnimationFrame(holdTimer);
    holdTimer = null;
    const fill = $("run").querySelector(".run-fill");
    if (fill) fill.style.width = "0%";
    $("run").classList.remove("holding");
    paintRunLabel();
    if (!completed) $("run").classList.remove("holding");
  }

  function onPress(event) {
    const action = state.selected;
    if (!action) return;
    // A deliberate press clears the one auto-retry granted by the last unlock.
    state.autoRerunUsed = false;
    if (!action.canSend) {
      void run();
      return;
    }
    event.preventDefault();
    beginHold(event);
  }

  async function run(afterUnlock = false, probeAddresses = null) {
    const action = state.selected;
    if (!action) return;
    if (afterUnlock) state.autoRerunUsed = true;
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
      toast("The marked fields are the reason. Nothing was run.", "warn", "not yet");
      const firstBad = $("form").querySelector(".field.bad input, .field.bad select, .field.bad textarea");
      if (firstBad && firstBad.focus) firstBad.focus();
      return;
    }

    // Snapshot before the await: by the time the run is accepted, lastArgv and the
    // exit word already describe the new job.
    const previous = state.lines.length
      ? { lines: state.lines.slice(), argv: (state.lastArgv || []).slice(), command: state.lastCommand, exitWord: state.lastExitWord }
      : null;
    const values = VM.collect(action, state.values);
    // `probeAddresses` means the pick was pressed: the probe is imported and called,
    // and no command line exists to run (or to show).
    const res = probeAddresses
      ? await api.probe(action.id, values, probeAddresses)
      : await api.run(action.id, values);
    if (!res.ok) {
      toast(res.error, "bad");
      return;
    }
    state.jobId = res.jobId;
    state.lastArgv = res.argv || [];
    state.lastCommand = res.command || null;
    state.awaitingTarget = null;
    state.prev = previous;
    state.lines = [];
    resetFleet();
    state.running = true;
    state.lastLineAt = Date.now();
    state.lastExit = null;
    state.lastExitWord = null;
    // Through the renderer, not around it: this is the one moment the previous run
    // has to be painted, and clearing `#out` by hand here skipped it.
    rerenderConsole();
    $("run").disabled = true;
    paintRunLabel();
    paintRunNote();
    $("stop").hidden = false;
    $("job-head").hidden = false;
    $("job-cmd").textContent = res.command || VM.formatArgv(res.argv);
    $("job-time").textContent = "0.0s";
    setJobState(null);
    startTimer();
    startAgeTick();
    $("run-progress").hidden = false;
    setView("console");
    appendLine("out", `$ ${res.command || VM.formatArgv(res.argv)}`);
    const held = state.heldLines.get(res.jobId) || [];
    state.heldLines.delete(res.jobId);
    for (const entry of held) {
      state.lastLineAt = Date.now();
      state.lines.push(entry);
      appendLine(entry.stream, entry.line);
    }
    // Nothing else is waiting for those ids, and a job that ended unfollowed would
    // otherwise hold its lines for the life of the window.
    for (const id of [...state.heldLines.keys()]) if (id !== state.jobId) state.heldLines.delete(id);

    const box = $("warnings");
    box.textContent = "";
    // Warnings live in the strip under the form, where they stay readable for the
    // whole run. Toasting them too would just cover the output that is arriving.
    for (const w of res.warnings || []) box.appendChild(el("div", "w", w));
  }

  function finishRun(exitCode, walletLocked, stopRequested) {
    // A Stop is an ending the operator asked for. The CLI now exits 143 for it (it
    // writes its run log first — see src/signals.ts), so read the request, not the
    // number: "stopped", never "exit 143".
    const stopped = !!stopRequested;
    const word = (code) => (stopped ? "stopped" : code === null ? "stopped" : `exit ${code}`);
    state.running = false;
    $("run-progress").hidden = true;
    stopTimer();
    if (state.startedAt) $("job-time").textContent = VM.fmtDuration(Date.now() - state.startedAt);
    $("stop").hidden = true;
    $("run").disabled = false;
    paintRunLabel();
    paintRunNote();
    state.lastExit = exitCode;
    state.lastExitWord = word(exitCode);
    paintStrip();
    setJobState(exitCode, stopped);
    if (state.plan && state.plan.fireAt) state.fired = true;
    if (state.lines.length) {
      const ms = state.startedAt ? Date.now() - state.startedAt : null;
      appendStamp(stopped ? "stopped" : exitCode === 0 ? "exit 0" : word(exitCode), ms, !stopped && exitCode === 0);
    }
    // Read the scan back out of the transcript. A report that is in the window is a
    // report a person can act on, whichever action produced it — parsed as whatever
    // THIS action reports (contracts, mint selectors, token ids), per the registry.
    const plan = state.selected ? VM.pickPlan(state.selected) : null;
    const reported = VM.reportRows(
      state.selected,
      state.lines.map((entry) => entry.line ?? entry.text ?? "")
    );
    // Whether the child was already told what to act on: `--target`, `--select` or
    // `--token-id`, in any position.
    // A probe job has no argv: its pick IS the addresses it was handed, so it counts
    // as told-what-to-act-on without a flag to point at.
    const sentPick = !!state.lastCommand || (state.lastArgv || []).some(
      (a) => a === "--target" || String(a).startsWith("--target=") ||
        a === "--select" || String(a).startsWith("--select=") ||
        a === "--token-id" || String(a).startsWith("--token-id=")
    );
    const noun =
      plan && plan.kind === "selector"
        ? "selector"
        : plan && plan.kind === "tokenId"
          ? "token"
          : plan && plan.kind === "phase"
            ? "phase"
            : "contract";
    if (reported.length) {
      state.reported = {
        chain: state.values.chain || null,
        actionId: state.selected ? state.selected.id : null,
        rows: reported,
        at: Date.now(),
      };
      // Keep the ticks this run was given: the field still says them, and a picker
      // reading "nothing selected" over a filled field is a lie about what the next
      // press will send. Addresses match addresses, ranks match ranks, ids match ids.
      const spec = String((plan && plan.writes && state.values[plan.writes]) || state.values.target || "").trim();
      const asked = /^\s*all\s*$/i.test(spec)
        ? reported.map((r) => keyFor(plan ? plan.kind : "contract", r))
        : spec
            .split(/[\s,]+/)
            .map((v) => v.trim())
            .filter(Boolean)
            .map((v) => {
              if (plan && plan.kind === "selector") return String(Number(v)) === "NaN" ? null : String(Number(v));
              if (plan && plan.kind === "tokenId") return v;
              return /^0x[0-9a-fA-F]{40}$/.test(v) ? v.toLowerCase() : null;
            })
            .filter((v) => v !== null);
      // A field can still hold the other spelling (a person typed ranks into the
      // target field before ticking anything), so ranks are matched too.
      const askedRanks = /^\s*all\s*$/i.test(spec)
        ? []
        : spec
            .split(/[\s,]+/)
            .map((v) => Number(v.trim()))
            .filter((n) => Number.isInteger(n) && n > 0);
      state.picked = new Set([
        ...asked.filter((k) => reported.some((r) => keyFor(plan ? plan.kind : "contract", r) === k)),
        ...reported.filter((r) => askedRanks.includes(r.rank)).map((r) => keyFor(plan ? plan.kind : "contract", r)),
      ]);
      // The picker lives inside the form, and `refresh()` only repaints values — so a
      // report that arrives after the form was built needs the form rebuilt around it.
      renderForm();
      if (!sentPick && plan) {
        // The run ranked rows and there is no terminal in here to ask in: the child
        // printed its menu, refused with "no TTY" and exited. That refusal is the
        // window's cue, not a failure — the rows above are the menu, so say so in the
        // window's own words and leave the run one tick away.
        state.awaitingTarget = reported.length;
        const chains = [...new Set(reported.map((r) => r.chain).filter(Boolean))];
        appendLine(
          "out",
          `  reported ${reported.length} ${noun}${reported.length === 1 ? "" : "s"}` +
            (chains.length > 1 ? ` across ${chains.join(", ")}` : "") +
            " — tick one or more in the menu, then press " +
            (plan.writes === "select"
              ? "mint"
              : plan.writes === "tokenId"
                ? "snipe"
                : VM.pickPrimary(state.selected)?.kind === "carry"
                  ? `"probe" to send them to ${(state.actions.find((a) => a.id === VM.pickPrimary(state.selected).dest) || { label: VM.pickPrimary(state.selected).dest }).label.replace(/ — .*$/, "")}`
                  : "target") +
            " (a window has no terminal for the CLI to ask in)."
        );
        toast(
          `${reported.length} ${noun}${reported.length === 1 ? "" : "s"} reported. Tick them in the menu to act on them.`,
          "ok",
          "awaiting a pick"
        );
      } else {
        // The run was already told what to act on, and has now reported: the menu
        // holds the same rows, so the next pick is a tick away instead of a re-scan.
        toast(
          `${reported.length} ${noun}${reported.length === 1 ? "" : "s"} reported — the menu keeps them workable`,
          "ok",
          "reported"
        );
      }
      // A menu nobody can see is not a menu: bring it into view after every report.
      const menu = document.querySelector(".report-pick");
      if (menu && menu.scrollIntoView) menu.scrollIntoView({ block: "nearest" });
    }
    refresh();
    if (walletLocked) {
      // The one ending that is not a failure: the run reached the point where it
      // needs a key, found the wallet locked, and said so. The screening output is
      // above and stands — ask for the passphrase IN THE CONSOLE, right under that
      // output, and re-run the same action once the file actually opens.
      state.awaitingWallet = true;
      paintRunNote(); // the note is the run's own explanation of where it stopped
      appendLine("err", "  wallet locked — type the passphrase in the console to unlock and re-run");
      setView("console");
      openWalletAsk(
        state.autoRerunUsed
          ? "That passphrase did not open the wallet file — nothing was re-run."
          : ""
      );
    } else if (stopped) {
      // Deliberate: nothing was cancelled mid-flight that we can name, and the log
      // above says what had already happened.
      toast("Stopped on request. Whatever it had already done is in the log above.", "warn", "stopped");
    } else if (exitCode !== 0 && !state.awaitingTarget) {
      // One refusal deserves its own words: a contract that was on the report and
      // is gone from the next scan. It is not a failure of the run — it is the
      // guarantee working, because acting on "rank 2" instead would have minted a
      // different contract.
      const left = state.lines
        .map((entry) => String(entry.line ?? entry.text ?? ""))
        .filter((l) => /is not in this ranking/.test(l))
        .pop();
      if (left) {
        toast(
          "A picked contract is not in the new ranking — it left the window. Nothing was sent; pick again from the fresh report.",
          "warn",
          "left the window"
        );
      } else {
        toast(`The command stopped with exit ${exitCode === null ? "unknown" : exitCode}. Its output is above.`, "warn", "refused");
      }
    }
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
      } else {
        trapTab(e, $("palette"), true);
      }
    });

    $("run").addEventListener("pointerdown", onPress);
    $("run").addEventListener("pointerup", () => cancelHold(false));
    $("run").addEventListener("pointerleave", () => cancelHold(false));
    $("run").addEventListener("pointercancel", () => cancelHold(false));
    // Keyboard: the same hold, on the same key the hint names. Enter on a focused
    // button fires `click`; hold-to-actuate needs keydown/keyup instead.
    $("run").addEventListener("keydown", (e) => {
      if (e.key === "Enter" || e.key === " ") {
        if (state.selected && state.selected.canSend) {
          e.preventDefault();
          onPress(e);
        }
      }
    });
    $("run").addEventListener("keyup", (e) => {
      if (e.key === "Enter" || e.key === " ") cancelHold(false);
    });
    $("run").addEventListener("blur", () => cancelHold(false));
    $("stop").addEventListener("click", async () => {
      if (state.jobId) await api.stop(state.jobId);
      toast("SIGTERM sent. The child decides when to stop.", "warn");
    });
    $("copy-cmd").addEventListener("click", async () => {
      const btn = $("copy-cmd");
      try {
        await navigator.clipboard.writeText($("argv-preview").textContent.trim());
        btn.classList.add("done");
        setTimeout(() => btn.classList.remove("done"), 1200);
        toast("The command line is on your clipboard.", "ok");
      } catch (e) {
        toast("The clipboard refused the write.", "bad");
      }
    });

    $("wallet-chip").addEventListener("click", () => {
      const pop = $("wallet-pop");
      if (!pop.hidden) return closeWalletPop();
      openWalletPop();
    });
    $("pop-close").addEventListener("click", () => closeWalletPop());
    // Clicking anywhere else closes it, the way every panel in every window does —
    // and focus goes back to the readout that opened it, so Tab carries on from there.
    document.addEventListener("pointerdown", (e) => {
      const pop = $("wallet-pop");
      if (pop.hidden) return;
      if (pop.contains(e.target) || $("wallet-chip").contains(e.target)) return;
      closeWalletPop();
    });
    /**
     * Both unlock surfaces (the wallet readout's popover and the console's
     * after-run ask) go through one verdict. A verified unlock that answered a
     * locked run re-runs that same action once; nothing is retried on a refusal.
     */
    async function applyUnlock(res, source) {
      await refreshWallet();
      // The note under the press names the wallet's state ("…wallet locked…"), so
      // it has to be repainted the moment that state changes.
      paintRunNote();
      if (!res.held) {
        if (source === "console") $("ask-note").textContent = res.note;
        else $("wallet-note").textContent = res.note;
        return;
      }
      closeWalletAsk();
      closeWalletPop();
      if (state.awaitingWallet) {
        state.awaitingWallet = false;
        paintRunNote();
        // The console itself shows the new `$ …` line, so no toast is needed over
        // the pane the operator is reading.
        if (!state.autoRerunUsed) {
          void run(true);
          return;
        }
      } else {
        toast(res.note, "ok", "unlocked");
      }
      $("run").focus();
    }

    $("unlock").addEventListener("click", async () => {
      const pass = $("pass").value;
      if (!pass) return toast("Type the passphrase first.", "warn");
      const res = await api.unlock(pass);
      $("pass").value = "";
      $("wallet-note").textContent = res.note;
      $("wallet-note").className = `pop-note ${res.held ? "ok" : "bad"}`;
      await applyUnlock(res, "popover");
    });
    $("pass").addEventListener("keydown", (e) => {
      if (e.key === "Enter") $("unlock").click();
    });

    async function unlockFromConsole() {
      const pass = $("ask-pass").value;
      if (!pass) {
        $("ask-note").textContent = "Type the passphrase first.";
        return;
      }
      $("ask-note").textContent = "";
      const res = await api.unlock(pass);
      $("ask-pass").value = "";
      await applyUnlock(res, "console");
    }
    $("ask-unlock").addEventListener("click", () => void unlockFromConsole());
    $("ask-pass").addEventListener("keydown", (e) => {
      if (e.key === "Enter") void unlockFromConsole();
    });
    $("ask-cancel").addEventListener("click", () => {
      closeWalletAsk();
      state.awaitingWallet = false;
      paintRunNote();
      $("run").focus();
      toast("Unlock cancelled — nothing was sent.", "warn", "cancelled");
    });
    $("forget").addEventListener("click", async () => {
      await api.forget();
      await refreshWallet();
      paintRunNote();
      $("wallet-note").textContent = "Passphrase dropped.";
      toast("Dropped from memory. A running child keeps its copy until it exits.", "ok");
    });

    $("filter").addEventListener("input", (e) => {
      state.filter = e.target.value.trim();
      rerenderConsole();
      paintLineCount();
    });
    $("follow").addEventListener("click", () => {
      state.follow = !state.follow;
      $("follow").classList.toggle("on", state.follow);
    });
    $("clear").addEventListener("click", () => {
      state.lines = [];
      state.prev = null;
      rerenderConsole();
      $("stat-lines").textContent = "0 lines";
    });
    $("copy").addEventListener("click", async () => {
      const text = state.lines.map((l) => VM.stripAnsi(l.line)).join("\n");
      try {
        await navigator.clipboard.writeText(text);
        toast(`${state.lines.length} lines on your clipboard.`, "ok");
      } catch (e) {
        toast("The clipboard refused the write.", "bad");
      }
    });
    for (const tab of document.querySelectorAll(".tab")) {
      tab.addEventListener("click", () => setView(tab.dataset.view));
    }
    const preflightBtn = $("preflight-btn");
    if (preflightBtn) preflightBtn.addEventListener("click", () => void runPreflight());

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
        // Same rule as the button: a run that can spend is held, not clicked. The
        // keyboard hold starts here and completes on its own if the key stays down.
        if (state.selected && state.selected.canSend) beginHold(e);
        else void run();
      }
      if (e.key === "Escape") {
        if (state.palette.open) closePalette();
        closeWalletPop();
        if (!$("wallet-ask").hidden) $("ask-cancel").click();
      }
    });

    // The countdown is the one thing that must stay true while nothing else moves.
    if (!clockTimer) {
      clockTimer = setInterval(paintClock, 1000);
    }

    // Scrolled up out of the newest lines: offer the way back instead of yanking
    // the view or silently dropping the follow.
    $("out").addEventListener("scroll", () => {
      const out = $("out");
      const atBottom = out.scrollHeight - out.scrollTop - out.clientHeight < 24;
      $("jump-latest").hidden = atBottom || state.lines.length === 0;
    });
    $("jump-latest").addEventListener("click", () => {
      state.follow = true;
      $("follow").classList.add("on");
      const out = $("out");
      out.scrollTop = out.scrollHeight;
      $("jump-latest").hidden = true;
    });

    api.onLine(({ jobId, stream, line }) => {
      // A line can arrive before the window has adopted its job: an in-process probe
      // starts printing the moment it is called, while the id it belongs to is still
      // in flight (§16), and `run()` clears the pane when that id lands. Held here,
      // replayed there — otherwise the probe's own first lines are wiped by the very
      // answer that started it.
      if (jobId && (!state.running || jobId !== state.jobId)) {
        const held = state.heldLines.get(jobId) || [];
        held.push({ stream, line });
        state.heldLines.set(jobId, held);
        return;
      }
      state.lastLineAt = Date.now();
      // An event is data, not prose: it fills the fleet table and stays out of the
      // console, which is where a person reads what happened in words.
      if (stream === "out" && absorbRunEvent(line)) return;
      state.lines.push({ stream, line });
      appendLine(stream, line);
      if (state.lines.length > MAX_LINES) {
        state.lines.splice(0, state.lines.length - MAX_LINES);
        const out = $("out");
        while (out.childElementCount > MAX_LINES) out.removeChild(out.firstElementChild);
      }
      paintLineCount();
    });
    api.onEnd(({ exitCode, walletLocked, stopRequested }) => finishRun(exitCode, !!walletLocked, !!stopRequested));
  }

  const EXAMPLES = [
    { id: "doctor", label: "Check my setup" },
    { id: "auth-scan", label: "Is this site mintable?" },
    { id: "selectors", label: "Inspect a contract" },
  ];

  function renderExamples() {
    const host = $("empty-examples");
    if (!host) return;
    host.textContent = "";
    for (const example of EXAMPLES) {
      const action = state.actions.find((a) => a.id === example.id);
      if (!action) continue;
      const chip = el("button", "example");
      chip.type = "button";
      const glyph = el("span", "e-glyph");
      glyph.appendChild(icon(GLYPHS[action.group] || GLYPHS.Inspect, 13));
      chip.appendChild(glyph);
      chip.appendChild(el("span", null, example.label));
      chip.addEventListener("click", () => selectAction(action));
      host.appendChild(chip);
    }
  }

  async function boot() {
    const mod = state.isMac ? "⌘" : "Ctrl ";
    $("search-kbd").textContent = `${mod}K`;
    $("e-k").textContent = `${mod}K`;
    $("e-r").textContent = `${mod}enter`;
    $("o-k").textContent = `${mod}K`;
    $("o-r").textContent = `${mod}enter`;
    // Only the keycap is rewritten here: the press keeps its own label span,
    // because the label is state ("hold to run") and this is a hint.
    $("run").querySelector("kbd").textContent = `${mod}enter`;
    initLayout();
    await paintIdentity();
    state.actions = await api.listActions();
    renderSidebar();
    // Reopen the screen this window was last on. The strip, the form and the total
    // line only mean anything once an action is chosen, so a window that forgot made
    // every launch start as an empty docket — which is what "the UI looks empty" was.
    // The *values* are never restored: an address or a price is not saved state, and a
    // remembered one would be a filled form nobody typed.
    const last = lastActionId();
    const reopen = last ? state.actions.find((a) => a.id === last) : null;
    if (reopen) selectAction(reopen);
    renderExamples();
    await refreshWallet();
    wire();
    if (state.wallet.wallet && state.wallet.wallet.note) $("wallet-note").textContent = state.wallet.wallet.note;
    paintStrip();
  }

  // If the bridge itself is broken (a preload that did not load, an IPC handler
  // that threw) the window would otherwise render its empty state forever with no
  // hint that anything is wrong — the same silent failure the main process now
  // refuses to have.
  boot().catch((err) => {
    const host = $("empty-examples");
    if (host) {
      host.textContent = "";
      host.appendChild(el("p", "dim", "This window could not talk to minter."));
      host.appendChild(el("p", "dim", String((err && err.message) || err)));
      host.appendChild(el("p", "dim", "Run `npm run window:selftest` in the terminal for the reason."));
    }
    console.error("boot failed", err);
  });
})();
