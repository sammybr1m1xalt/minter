// ── Pure view logic for the window ───────────────────────────────────────────
//
// No DOM, no IPC, no Electron: everything here is a function of its arguments, so
// it can be tested in plain Node while the window loads it as a classic script.
// (Classic script + this UMD shim is deliberate: the renderer is loaded from
// file://, where ES modules are blocked, and the repo has no bundler.)
//
// The rules mirror src/gui/tui.ts on purpose — a person switching between the
// window and the shell menu should not have to relearn anything.
(function (root, factory) {
  if (typeof module === "object" && module.exports) module.exports = factory();
  else root.MinterVM = factory();
})(typeof globalThis !== "undefined" ? globalThis : this, function () {
  "use strict";

  // ── command line ───────────────────────────────────────────────────────────
  //
  // The window shows the exact argv before you press Run. Colouring it — flag,
  // value, address, number — is the cheapest way to make that line readable at a
  // glance, and it happens here so the rule is testable in Node.

  const ADDRESS_RE = /^0x[0-9a-fA-F]{6,}$/;
  const NUMBER_RE = /^-?\d+(\.\d+)?$/;

  /** @returns [{text, cls}] tokens of `minter <argv…>` for display. */
  function argvSegments(argv) {
    const items = Array.isArray(argv) ? argv.map((a) => String(a)) : [];
    const out = [{ text: "minter", cls: "t-bin" }];
    for (const item of items) {
      let cls = "t-val";
      if (item.startsWith("--")) cls = "t-flag";
      else if (ADDRESS_RE.test(item)) cls = "t-addr";
      else if (NUMBER_RE.test(item)) cls = "t-num";
      out.push({ text: item, cls });
    }
    return out;
  }

  /** "just now", "4m ago", "3h ago", "2d ago" — for the runs list. */
  function fmtAgo(ms) {
    if (!Number.isFinite(ms) || ms < 0) return "—";
    const s = Math.round(ms / 1000);
    if (s < 45) return "just now";
    const m = Math.round(s / 60);
    if (m < 60) return `${m}m ago`;
    const h = Math.round(m / 60);
    if (h < 24) return `${h}h ago`;
    return `${Math.round(h / 24)}d ago`;
  }

  // ── form sections ──────────────────────────────────────────────────────────
  //
  // Twenty fields in one flat column is a wall. Grouping them by what they do
  // makes the screen readable, and hiding the ones almost nobody touches keeps the
  // first view to the decisions that matter. The registry still owns the fields;
  // this only decides where they sit.

  const SECTION_ORDER = ["Details", "Limits", "Timing", "Advanced"];

  const LIMIT_KEYS = ["maxPrice", "maxTotal", "quantity", "wallets", "select", "count", "minOut", "slippage", "amount", "amount0", "amount1", "initialPrice", "top", "minVolumeUsd", "positionUsd", "priceMove"];
  const TIMING_KEYS = ["at", "whenOpen", "watchPhase", "window", "blocks", "fromBlock", "toBlock", "last", "newOnly"];
  const ADVANCED_KEYS = ["argsJson", "proof", "signature", "abiFile", "abiUrl", "allowGated", "yes", "rbf", "debug", "rpc", "noProbe", "dryRun", "noBuy", "allowHooks", "poolType", "fromSite", "sub"];

  function sectionFor(field) {
    const key = field.key;
    if (key.startsWith("abi")) return "Advanced";
    if (LIMIT_KEYS.includes(key)) return "Limits";
    if (TIMING_KEYS.includes(key)) return "Timing";
    if (ADVANCED_KEYS.includes(key)) return "Advanced";
    return "Details";
  }

  /**
   * Fields grouped for display, in registry order inside each section.
   * @returns [{section, fields}]
   */
  function groupFields(action, values) {
    const visible = visibleFields(action, values);
    const buckets = new Map();
    for (const field of visible) {
      const name = sectionFor(field);
      if (!buckets.has(name)) buckets.set(name, []);
      buckets.get(name).push(field);
    }
    return SECTION_ORDER.filter((name) => buckets.has(name)).map((name) => ({
      section: name,
      fields: buckets.get(name),
    }));
  }

  // ── registry ───────────────────────────────────────────────────────────────

  /**
   * Ranked search: a name match is what the operator meant, a summary mention is
   * only a hint. (Unranked, "auth" used to put "Mints" first because its summary
   * says it honours the auth-gate scan.)
   */
  function searchActions(actions, query) {
    const q = String(query || "").trim().toLowerCase();
    if (!q) return actions.slice();
    const score = (a) => {
      const id = a.id.toLowerCase();
      // Labels carry an em-dash description ("Volume sweep — thin liquidity …");
      // only the name the list shows should count as a name match, or a word in
      // the blurb outranks an action that actually lives in that group.
      const name = a.label.split(" — ")[0].toLowerCase();
      if (id.startsWith(q) || name.startsWith(q)) return 0;
      if (id.includes(q) || name.includes(q)) return 1;
      if (a.group.toLowerCase().includes(q)) return 2;
      if (a.label.toLowerCase().includes(q) || a.summary.toLowerCase().includes(q)) return 3;
      return null;
    };
    return actions
      .map((a, i) => ({ a, i, s: score(a) }))
      .filter((x) => x.s !== null)
      .sort((x, y) => x.s - y.s || x.i - y.i)
      .map((x) => x.a);
  }

  function groupActions(actions) {
    const out = [];
    for (const a of actions) {
      const hit = out.find((g) => g.group === a.group);
      if (hit) hit.actions.push(a);
      else out.push({ group: a.group, actions: [a] });
    }
    return out;
  }

  // ── forms ──────────────────────────────────────────────────────────────────

  function shouldAsk(field, values) {
    if (!field.showWhen) return true;
    const other = values[field.showWhen.key];
    if (field.showWhen.equals !== undefined) return other === field.showWhen.equals;
    return Boolean(other);
  }

  function visibleFields(action, values) {
    return action.fields.filter((f) => shouldAsk(f, values));
  }

  /**
   * Turn one raw control value into what `buildArgv` expects.
   *
   * Blank means "not set" for every type, which is how an optional flag is left
   * off the command line rather than passed as an empty string.
   */
  function coerce(field, raw) {
    if (field.type === "bool") {
      const on = raw === true || raw === "true";
      return { value: on };
    }
    const text = String(raw == null ? "" : raw).trim();
    if (text === "") return { value: "" };
    if (field.type === "number") {
      if (!/^-?\d+(\.\d+)?$/.test(text)) return { value: text, error: `${field.label} must be a number` };
      return { value: text };
    }
    if (field.type === "json") {
      try {
        const parsed = JSON.parse(text);
        if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
          return { value: text, error: `${field.label} must be a JSON object` };
        }
        return { value: text };
      } catch (e) {
        return { value: text, error: `${field.label}: ${e.message}` };
      }
    }
    return { value: text };
  }

  /** Errors keyed by field, for the form to paint. Empty object means "ready". */
  function validate(action, values) {
    const errors = {};
    for (const field of visibleFields(action, values)) {
      const { value, error } = coerce(field, values[field.key]);
      if (error) {
        errors[field.key] = error;
        continue;
      }
      if (field.required && (value === "" || value === false)) {
        errors[field.key] = `${field.label} is required`;
      }
    }
    return errors;
  }

  /** The values object to hand to the main process. */
  function collect(action, values) {
    const out = {};
    for (const field of visibleFields(action, values)) {
      const { value, error } = coerce(field, values[field.key]);
      if (error) continue;
      if (value === "" || value === false) continue;
      out[field.key] = value;
    }
    return out;
  }

  function isReady(action, values) {
    return Object.keys(validate(action, values)).length === 0;
  }

  // ── display ────────────────────────────────────────────────────────────────

  function shellQuote(token) {
    return /^[A-Za-z0-9_@%+=:,./-]+$/.test(token) ? token : `'${token.replace(/'/g, `'\\''`)}'`;
  }

  function formatArgv(argv) {
    return ["minter"].concat(argv.map(shellQuote)).join(" ");
  }

  function fmtDuration(ms) {
    if (ms == null) return "—";
    if (ms < 1000) return `${ms}ms`;
    const s = ms / 1000;
    if (s < 60) return `${s.toFixed(s < 10 ? 1 : 0)}s`;
    const m = Math.floor(s / 60);
    const rest = Math.round(s % 60);
    return `${m}m ${rest}s`;
  }

  // ── ANSI ───────────────────────────────────────────────────────────────────
  //
  // chalk writes colour codes to the child's stdout once FORCE_COLOR is set, so
  // the console pane has to understand them. Everything is mapped onto CSS
  // classes: the window runs under a strict CSP, where inline styles are the one
  // thing that would silently not apply.

  const ANSI_16 = ["black", "red", "green", "yellow", "blue", "magenta", "cyan", "white"];

  /** Nearest of the 16 classic colours for an xterm-256 index. */
  function ansi256To16(n) {
    if (n < 16) return ANSI_16[n % 8] + (n >= 8 ? "-bright" : "");
    if (n >= 232) {
      const level = n - 232; // 0..23 greys
      if (level < 6) return "black";
      if (level < 14) return "white";
      return "white-bright";
    }
    const i = n - 16;
    const r = Math.floor(i / 36);
    const g = Math.floor((i % 36) / 6);
    const b = i % 6;
    const max = Math.max(r, g, b);
    const bright = max >= 4 ? "-bright" : "";
    if (max <= 1) return "black";
    if (r === max && g === max && b === max) return "white" + bright;
    if (r >= g && r >= b) return (g > b ? "yellow" : "red") + bright;
    if (g >= r && g >= b) return (b > r ? "cyan" : "green") + bright;
    return (r > g ? "magenta" : "blue") + bright;
  }

  /**
   * Split one line into styled runs.
   *
   * Returns [{text, cls}] where cls is a space-separated class list. `\r` is
   * honoured by keeping only what follows the last carriage return, which is how
   * a progress bar rewrites itself.
   */
  function ansiSegments(line) {
    const raw = String(line == null ? "" : line);
    const text = raw.lastIndexOf("\r") >= 0 ? raw.slice(raw.lastIndexOf("\r") + 1) : raw;
    const out = [];
    const style = { fg: null, bg: null, bold: false, dim: false, italic: false, underline: false, inverse: false };
    const cls = () => {
      const parts = [];
      if (style.fg) parts.push(`fg-${style.fg}`);
      if (style.bg) parts.push(`bg-${style.bg}`);
      if (style.bold) parts.push("a-bold");
      if (style.dim) parts.push("a-dim");
      if (style.italic) parts.push("a-italic");
      if (style.underline) parts.push("a-underline");
      if (style.inverse) parts.push("a-inverse");
      return parts.join(" ");
    };
    const push = (chunk) => {
      if (!chunk) return;
      out.push({ text: chunk, cls: cls() });
    };

    let buf = "";
    for (let i = 0; i < text.length; i++) {
      const ch = text[i];
      if (ch !== "\x1b") {
        buf += ch;
        continue;
      }
      push(buf);
      buf = "";
      // CSI … m
      const m = /^\x1b\[([0-9;]*)m/.exec(text.slice(i));
      if (!m) {
        // Some other escape (cursor moves, etc). Skip its final byte.
        const other = /^\x1b\[[0-9;?]*[A-Za-z]/.exec(text.slice(i));
        i += (other ? other[0].length : 1) - 1;
        continue;
      }
      i += m[0].length - 1;
      const codes = m[1] === "" ? [0] : m[1].split(";").map(Number);
      for (let k = 0; k < codes.length; k++) {
        const c = codes[k];
        if (c === 0) Object.assign(style, { fg: null, bg: null, bold: false, dim: false, italic: false, underline: false, inverse: false });
        else if (c === 1) style.bold = true;
        else if (c === 2) style.dim = true;
        else if (c === 3) style.italic = true;
        else if (c === 4) style.underline = true;
        else if (c === 7) style.inverse = true;
        else if (c === 22) { style.bold = false; style.dim = false; }
        else if (c === 23) style.italic = false;
        else if (c === 24) style.underline = false;
        else if (c === 27) style.inverse = false;
        else if (c === 39) style.fg = null;
        else if (c === 49) style.bg = null;
        else if (c >= 30 && c <= 37) style.fg = ANSI_16[c - 30];
        else if (c >= 90 && c <= 97) style.fg = ANSI_16[c - 90] + "-bright";
        else if (c >= 40 && c <= 47) style.bg = ANSI_16[c - 40];
        else if (c >= 100 && c <= 107) style.bg = ANSI_16[c - 100] + "-bright";
        else if (c === 38 || c === 48) {
          const isFg = c === 38;
          if (codes[k + 1] === 5) {
            const name = ansi256To16(codes[k + 2]);
            if (isFg) style.fg = name;
            else style.bg = name;
            k += 2;
          } else if (codes[k + 1] === 2) {
            // 24-bit: reduced to the classic palette rather than dropped, because
            // a line with no colour at all is harder to read than a close one.
            const [r, g, b] = [codes[k + 2], codes[k + 3], codes[k + 4]];
            const name = ansi256To16(16 + 36 * Math.round(r / 51) + 6 * Math.round(g / 51) + Math.round(b / 51));
            if (isFg) style.fg = name;
            else style.bg = name;
            k += 4;
          }
        }
      }
    }
    push(buf);
    return out.length ? out : [{ text: "", cls: "" }];
  }

  function stripAnsi(text) {
    return String(text == null ? "" : text).replace(/\x1b\[[0-9;?]*[A-Za-z]/g, "");
  }

  // ── tables ─────────────────────────────────────────────────────────────────

  /**
   * Find the widest run of pipe-separated lines in a block of output.
   *
   * Commands like --selectors and --lp-inspect print their findings as a table;
   * this turns that into rows without guessing at anything that is not one.
   */
  function parseTable(lines) {
    const plain = lines.map((l) => stripAnsi(typeof l === "string" ? l : l.text));
    let best = [];
    let run = [];
    const flush = () => {
      if (run.length > best.length) best = run;
      run = [];
    };
    for (const line of plain) {
      const cells = line.split("|").map((c) => c.trim());
      // At least four cells, and no empty cell in the middle. A separator rule
      // (---) counts as a row so tables with a rule under the header keep it.
      const isRow =
        cells.length >= 3 &&
        (/^[-+\s]*$/.test(line.replace(/\|/g, "")) || cells.slice(1, -1).every((c) => c !== ""));
      if (isRow) run.push(cells);
      else flush();
    }
    flush();
    if (best.length < 2) return null;

    // Trailing/leading decoration is decided per block, not per row: a leading
    // row-number column is dropped only when every row has one, and an empty
    // last cell only when every row ends that way. Slicing blindly ate the real
    // "note" column.
    const allNumericFirst = best.every((r) => r[0] === "" || r[0] === "#" || /^#?\d+$/.test(r[0]));
    const allEmptyLast = best.every((r) => r[r.length - 1] === "");
    const shaped = best
      .filter((r) => !/^[-+\s]*$/.test(r.join("")))
      .map((r) => {
        let cells = r.slice();
        if (allEmptyLast && cells[cells.length - 1] === "") cells = cells.slice(0, -1);
        if (allNumericFirst && (cells[0] === "" || cells[0] === "#" || /^#?\d+$/.test(cells[0]))) cells = cells.slice(1);
        return cells;
      });
    if (shaped.length < 2) return null;

    const width = Math.max(...shaped.map((r) => r.length));
    const pad = (r) => {
      const out = r.slice();
      while (out.length < width) out.push("");
      return out;
    };
    return { header: pad(shaped[0]), rows: shaped.slice(1).map(pad) };
  }

  return {
    searchActions,
    argvSegments,
    fmtAgo,
    sectionFor,
    groupFields,
    groupActions,
    shouldAsk,
    visibleFields,
    coerce,
    validate,
    collect,
    isReady,
    shellQuote,
    formatArgv,
    fmtDuration,
    ansiSegments,
    stripAnsi,
    parseTable,
    ansi256To16,
  };
});
