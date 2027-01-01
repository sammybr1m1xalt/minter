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

  /**
   * How a run's ending is written: "ok", "stopped", or "exit N".
   *
   * A Stop is the one ending the operator asked for. The CLI answers SIGTERM by
   * writing its run log and exiting 143 (src/signals.ts), so the number alone
   * cannot tell a deliberate stop from a failure — the request can, and it is
   * carried alongside the code. Words, not codes, in both places the window says
   * this: the strip and the log's stamp.
   */
  function exitWord(exitCode, stopRequested) {
    if (stopRequested) return "stopped";
    if (exitCode === null || exitCode === undefined) return "running";
    return exitCode === 0 ? "ok" : "exit " + exitCode;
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

  // "Trigger" is first when an action has one: on a snipe the question is not
  // "what am I buying" but "when does it fire", and a form that buries that under
  // sixteen caps is a form whose point is below the fold.
  const SECTION_ORDER = ["Trigger", "Details", "Limits", "Timing", "Advanced"];

  const LIMIT_KEYS = [
    // A ceiling, a size or a sample count: the numbers a run is bounded by.
    "maxPrice", "maxTotal", "quantity", "wallets", "select", "count", "minOut", "slippage", "slippageBps",
    "amount", "amount0", "amount1", "initialPrice", "top", "limit", "minVolumeUsd", "positionUsd", "priceMove",
    "minProfitUsd", "minRoi", "targetRoi", "minLiquidityUsd", "maxPriceImpact", "maxCandleDrop",
    "minVolumeMcapPct", "maxLiqMcap", "nativeUsd", "deadlineSec", "budget", "gasReserve",
  ];
  const TIMING_KEYS = [
    // When a run may act, and how long it waits before giving up.
    "at", "atGrace", "whenOpen", "openTimeout", "watchPhase", "watchTimeout", "window", "blocks",
    "fromBlock", "toBlock", "last", "newHours",
  ];
  const ADVANCED_KEYS = [
    // The rare overrides: things almost nobody sets, folded under "More options".
    "argsJson", "proof", "signature", "abiFile", "abiUrl", "abiContract", "allowGated", "yes", "rbf",
    "debug", "rpc", "noProbe", "dryRun", "noBuy", "allowHooks", "poolType", "fromSite", "sub",
    // reading a collection: reveal scan and rarity
    "rarity", "ids", "concurrency", "pick", "listings", "verifyIpfs", "opensea", "noDeep", "slug",
    "gateway", "ipfs", "tokenId", "noEnrich", "noBundles", "timeout", "json", "siteAuth", "siteBrowser",
    // token and pool knobs
    "allowLoss", "autoSell", "requireVerified", "fee", "tickSpacing", "tickLower", "tickUpper", "pool",
    "poolId", "hooks", "dex", "router", "factory", "quoteFrom", "price", "pairToken", "scanBlocks",
    "fundFromGas", "fundNative", "allowQuoteDisagreement", "allowTargetPoolBuy", "supply", "source",
    "allWindows", "tokens", "chains", "logFile", "all",
  ];

  function sectionFor(field) {
    const key = field.key;
    // A field may place itself. The default buckets are about how rare a knob is
    // across every action, and an input that is *the point* of one action can still
    // be an override for the rest: `--slug` is a rare hint for a mint, and the only
    // way to name a collection when a contract address maps to several. Folding it
    // in both places hid the answer to a refusal the child prints later.
    if (field.section && SECTION_ORDER.includes(field.section)) return field.section;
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
    // `whenTarget` travels with the field from src/gui/actions.ts (the registry is
    // the only place a field's condition is written); the evaluator lives here
    // because the window has to answer it as the operator types.
    if (field.whenTarget) {
      const raw = String((values && values.target) || "").trim();
      if (raw) {
        const parts = raw.split(/[\s,]+/).filter(Boolean);
        const shape = parts.every((p) => /^0x[0-9a-fA-F]{40}$/.test(p)) ? "address" : "ranks";
        if (shape !== field.whenTarget) return false;
      }
    }
    if (!field.showWhen) return true;
    const other = values[field.showWhen.key];
    if (field.showWhen.equals !== undefined) return other === field.showWhen.equals;
    return Boolean(other);
  }

  function visibleFields(action, values) {
    return action.fields.filter((f) => shouldAsk(f, values));
  }

  /**
   * The argv tokens ONE field contributes, if any — the renderer's half of
   * `buildArgv` in src/gui/actions.ts.
   *
   * It exists so the preview under the form is not a second implementation of the
   * rule: `choice` contributes the tokens of the position it is on (`--wait` for
   * "first pool", nothing for "at a market cap", whose number field emits `--mcap`
   * itself), and everything else contributes the flag and the value it holds.
   * `test/gui-view-model.test.ts` runs this beside the real builder.
   */
  function argvFor(field, values) {
    if (!shouldAsk(field, values)) return [];
    if (field.type === "choice") {
      const choices = field.choices || [];
      // No position chosen yet is the first position: an untouched form is the
      // one-shot buy it was before the control existed.
      const pick = choices.find((c) => c.value === values[field.key]) || choices[0];
      return pick ? (pick.argv || []).slice() : [];
    }
    const raw = values[field.key];
    const present = raw !== undefined && raw !== null && String(raw).trim() !== "" && raw !== false;
    if (!present) return [];
    if (field.type === "bool") return field.flag ? [field.flag] : [];
    // A secret is never argv: the CLI refuses a passphrase flag, so callers pass
    // it in the child's environment instead.
    if (field.type === "secret") return [];
    const text = String(raw).trim();
    return field.flag ? [field.flag, text] : [text];
  }

  /** The position a choice control is on (`{value,label,note,argv,runLabel}`). */
  function choicePick(field, values) {
    const choices = field.choices || [];
    return choices.find((c) => c.value === values[field.key]) || choices[0] || null;
  }

  /**
   * The same lag tolerance the sniper fires with (SNIPE_TOLERANCE_PCT in
   * src/token-snipe.ts). The window shows the ceiling a target implies, and a window
   * that answered 5% while the CLI enforced 3% would be lying about the one number
   * the operator is deciding on — so the two are pinned to each other by a test.
   */
  const SNIPE_TOLERANCE_PCT = 5;

  function fmtUsd(n) {
    return "$" + Math.round(n).toLocaleString("en-US");
  }

  /**
   * What the trigger control says the run will do, as words and not as flags.
   *
   * Derived, not remembered: the option's own note, plus — when a market cap is the
   * condition — the ceiling that target implies. A form that shows `--mcap 250000`
   * and leaves the operator to work out what happens past the target is asking them
   * to do arithmetic about their own money.
   */
  function triggerFacts(action, values) {
    const field = (action.fields || []).find((f) => f.type === "choice");
    if (!field) return null;
    const pick = choicePick(field, values);
    if (!pick) return null;
    const mcapField = (action.fields || []).find((f) => f.key === "mcap");
    const onMcap = Boolean(mcapField && shouldAsk(mcapField, values));
    const waiting = Boolean((pick.argv || []).length) || onMcap;
    const raw = String(values.mcap == null ? "" : values.mcap).replace(/[$,_]/g, "").trim();
    const target = raw && isFinite(Number(raw)) && Number(raw) > 0 ? Number(raw) : null;
    let verdict;
    if (onMcap) {
      verdict = target
        ? `Fires when the market cap rises to ${fmtUsd(target)} — up to ${fmtUsd(
            target * (1 + SNIPE_TOLERANCE_PCT / 100)
          )} still counts (${SNIPE_TOLERANCE_PCT}% feed lag); past that it keeps watching.`
        : "Set a market cap target — without one there is nothing to wait for.";
    } else if (pick.argv && pick.argv.length) {
      verdict = "Fires the moment a pool with real reserves exists, then buys once.";
    } else {
      verdict = "Nothing waits: this is the quote on this screen, sent once.";
    }
    return {
      value: pick.value,
      label: pick.label,
      note: pick.note || "",
      waiting,
      runLabel: pick.runLabel || null,
      verdict,
      deadline: waiting ? "No deadline — Ctrl-C, or Stop, ends the wait." : "",
    };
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

  // ── the docket's arithmetic ────────────────────────────────────────────────
  //
  // What the run will actually commit: how many tokens, across how many wallets,
  // against what ceiling, and when. All of it is derived from the same values the
  // argv preview uses, and the price rules are a mirror of
  // src/price-protection.ts — `test/gui-view-model.test.ts` runs the two side by
  // side, because a window that quietly disagrees with the CLI about a spend cap
  // is worse than one that shows nothing.

  /** "all" | "3" | "1,3" → how many wallets this run touches, when it can be known. */
  function resolveWallets(spec, walletCount) {
    const raw = String(spec == null ? "" : spec).trim();
    if (!raw || /^all$/i.test(raw)) {
      return Number.isFinite(walletCount) && walletCount > 0
        ? { count: walletCount, label: `all ${walletCount}` }
        : { count: null, label: "all" };
    }
    if (/^\d+$/.test(raw)) {
      const n = Number(raw);
      // "N" is the first N — but never more wallets than the file has.
      return { count: Number.isFinite(walletCount) && walletCount > 0 && n > walletCount ? walletCount : n, label: raw };
    }
    const parts = raw.split(",").map((p) => p.trim()).filter(Boolean);
    if (parts.length && parts.every((p) => /^\d+$/.test(p))) {
      return { count: parts.length, label: raw };
    }
    return { count: null, label: raw };
  }

  /**
   * "1" | "2" | "1:2,3:4" → tokens per wallet.
   * Bare numbers apply to every wallet; `wallet:count` pairs pick wallets.
   * Returns null for anything the CLI would refuse.
   */
  function parseQuantity(spec) {
    const raw = String(spec == null ? "" : spec).trim();
    if (!raw) return { perWallet: 1, pairs: null, total: null };
    const parts = raw.split(",").map((p) => p.trim()).filter(Boolean);
    if (!parts.length) return null;
    const pairs = [];
    let bare = null;
    for (const part of parts) {
      const m = /^(?:(\d+):)?(\d+)$/.exec(part);
      if (!m) return null;
      if (m[1] === undefined) {
        if (pairs.length) return null; // bare and per-wallet mixed: refused by the CLI
        bare = Number(m[2]);
        if (!Number.isInteger(bare) || bare < 1) return null;
      } else {
        if (bare !== null) return null;
        const n = Number(m[2]);
        if (!Number.isInteger(n) || n < 0) return null;
        pairs.push({ wallet: Number(m[1]), count: n });
      }
    }
    if (pairs.length) return { perWallet: null, pairs, total: pairs.reduce((sum, p) => sum + p.count, 0) };
    return { perWallet: bare, pairs: null, total: null };
  }

  /**
   * A max-price spec, resolved to the ceiling for the whole run.
   * Mirrors parsePriceSpec(): bare numbers are per unit and multiply up,
   * `Xtotal` is already a run total, `free` is zero, `any` is no ceiling.
   */
  function priceCeiling(spec, units) {
    const raw = String(spec == null ? "" : spec).trim().toLowerCase();
    if (!raw) return { kind: "unset", totalEth: null, unitEth: null };
    if (["any", "none", "unlimited"].includes(raw)) return { kind: "unlimited", totalEth: null, unitEth: null };
    if (raw === "free" || raw === "0" || raw === "0eth") return { kind: "free", totalEth: 0, unitEth: 0 };

    const isTotal = raw.endsWith("total");
    const clean = raw.replace(/eth$/, "").replace(/\/unit$/, "").replace(/total$/, "").trim();
    if (!/^(?:\d+(?:\.\d+)?|\.\d+)$/.test(clean)) return { kind: "unreadable", spec: raw };
    const num = Number(clean);
    if (!Number.isFinite(num) || num < 0) return { kind: "unreadable", spec: raw };
    const qty = Number.isInteger(units) && units > 0 ? units : 1;
    const total = isTotal ? num : num * qty;
    return {
      kind: "capped",
      totalEth: total,
      unitEth: isTotal ? total / qty : num,
      perUnit: !isTotal,
    };
  }

  /** ETH with a sane number of decimals: 0.0045, 0.1, 12. */
  function fmtEth(n) {
    if (!Number.isFinite(n)) return "—";
    if (n === 0) return "0";
    const s = n.toFixed(6).replace(/0+$/, "").replace(/\.$/, "");
    return s === "" ? "0" : s;
  }

  /**
   * "in 30s" | "in 5m" | "6:00" | "16:05:30" | ISO 8601 | unix seconds/ms → a Date.
   * Mirrors what the CLI accepts for --at; anything else is null (the CLI refuses
   * it too, but the window should not pretend to know when it would fire).
   */
  function parseAt(raw, now = Date.now()) {
    const text = String(raw == null ? "" : raw).trim();
    if (!text) return null;

    const rel = /^in\s+(\d+)\s*(s|sec|secs|m|min|mins|h|hr|hrs)$/i.exec(text);
    if (rel) {
      const n = Number(rel[1]);
      const unit = rel[2].toLowerCase()[0];
      const ms = unit === "s" ? n * 1000 : unit === "m" ? n * 60000 : n * 3600000;
      return new Date(now + ms);
    }

    const unix = /^\d{10}$/.exec(text);
    if (unix) return new Date(Number(text) * 1000);
    const unixMs = /^\d{13}$/.exec(text);
    if (unixMs) return new Date(Number(text));

    const clock = /^(\d{1,2}):(\d{2})(?::(\d{2}))?$/.exec(text);
    if (clock) {
      const h = Number(clock[1]);
      const m = Number(clock[2]);
      const sec = Number(clock[3] || 0);
      if (h > 23 || m > 59 || sec > 59) return null;
      const at = new Date(now);
      at.setHours(h, m, sec, 0);
      // A clock time already gone today means the next one.
      if (at.getTime() <= now) at.setDate(at.getDate() + 1);
      return at;
    }

    if (/^\d{4}-\d{2}-\d{2}T/.test(text)) {
      const t = Date.parse(text);
      return Number.isNaN(t) ? null : new Date(t);
    }
    return null;
  }

  /** Countdown for the clock: "4m 12s", "12s", "due", "3h 02m". */
  function fmtCountdown(ms) {
    if (!Number.isFinite(ms)) return "—";
    if (ms <= 0) return "due";
    // Floor, not round: a countdown that says 4m 00s while 3m 59s are left is
    // lying about a deadline.
    const s = Math.floor(ms / 1000);
    if (s < 60) return `${s}s`;
    const m = Math.floor(s / 60);
    if (m < 60) return `${m}m ${String(s % 60).padStart(2, "0")}s`;
    const h = Math.floor(m / 60);
    return `${h}h ${String(m % 60).padStart(2, "0")}m`;
  }

  /**
   * Everything the docket can say about what the current form commits to.
   *
   * Every field is nullable and carries `unknown` where it could not be worked
   * out: the window shows what it knows and says nothing where it does not, which
   * is the only honest option for numbers about money.
   */
  function planTotals(values, walletCount, now = Date.now()) {
    const v = values || {};
    const wallets = resolveWallets(v.wallets, walletCount);
    const qty = parseQuantity(v.quantity);

    const walletCountResolved = wallets.count;
    let tokens = null;
    if (qty) {
      if (qty.pairs) tokens = qty.total;
      else if (Number.isFinite(walletCountResolved)) tokens = qty.perWallet * walletCountResolved;
    }

    const ceiling = priceCeiling(v.maxPrice, tokens == null ? 1 : tokens);
    const fireAt = parseAt(v.at, now);
    const whenOpen = v.whenOpen === true || v.whenOpen === "true";

    return {
      wallets: walletCountResolved,
      walletLabel: wallets.label,
      perWallet: qty ? qty.perWallet : null,
      tokens,
      ceiling,
      /** "0.0045 ETH", "free", "no ceiling", or null when there is nothing to say. */
      capText:
        ceiling.kind === "capped"
          ? `${fmtEth(ceiling.totalEth)} ETH`
          : ceiling.kind === "free"
            ? "free"
            : ceiling.kind === "unlimited"
              ? "no ceiling"
              : null,
      capUnitText:
        ceiling.kind === "capped" && ceiling.perUnit && Number.isFinite(tokens) && tokens > 1
          ? `${fmtEth(ceiling.unitEth)} ETH/unit`
          : null,
      fireAt,
      whenOpen,
      firesInMs: fireAt ? fireAt.getTime() - now : null,
      firesText: whenOpen
        ? "when it opens"
        : fireAt
          ? fmtCountdown(fireAt.getTime() - now)
          : null,
    };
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

  /**
   * The ranked report `--hot` prints, as rows a window can act on.
   *
   * The scan prints a numbered table and then — in a terminal — asks which numbers
   * to target. A window has no terminal, so the child prints the table, refuses with
   * "pass --target" and exits; the rows were there all along, sitting in the
   * transcript, unclickable. Reading them back is what makes a reported contract
   * targetable here the way it is at a prompt.
   *
   * The columns are printed with padEnd, so the gaps are the delimiters. The two
   * figures — mints, then minters — are the last place two bare integers sit together
   * with a gutter after them; left of them the *last* whitespace-delimited token is
   * the type, and everything before that is the name. Taking the pair from the left
   * instead reads `erc721` as the type `erc` and 721 mints: a real report on
   * ink-sepolia did exactly that before this was fixed.
   */
  // The rightmost "N  M   " in a row: mints, minters and the gutter before the
  // cost. Rightmost, because a type such as erc721 ends in digits and would answer
  // a leftmost search as "erc" with 721 mints.
  function lastIntPair(text) {
    const re = /(?:^|\s)(\d+)\s+(\d+)\s{2,}/g;
    let found = null;
    let hit;
    while ((hit = re.exec(text))) {
      const lead = hit[0].indexOf(hit[1]);
      found = { index: hit.index + lead, mints: hit[1], minters: hit[2], length: hit[0].length - lead };
    }
    return found;
  }

  /**
   * The rank that goes in `--target`, not the one printed under each table.
   *
   * `--hot --chains a,b` prints one table per chain and then numbers the menu it
   * offers in a terminal 1..N across *all* of them (`flat` in src/hot-cli.ts), so the
   * second chain's first row is rank 11 on a ten-row chain, not rank 1. Reading the
   * printed per-table numbers would target the wrong contracts — or, as it did in a
   * window, hide every chain after the first because only one table was parsed.
   */
  function parseReport(lines) {
    const rows = [];
    let chain = null;
    let chainId = null;
    let tableWindow = null;
    let inTable = false;
    let offset = 0;
    let widest = 0;
    // What the open table's header said its rows look like: "pair" (mints +
    // minters, as `hot` prints), "count" (one buyers column, as `tokens-hot`
    // prints), or "either" when the header says neither and the row is tried both
    // ways.
    let tableShape = "either";
    // Close the table we were in: its rows occupy the next ranks in the run.
    const endTable = () => {
      if (!inTable) return;
      offset += widest;
      inTable = false;
      widest = 0;
      tableShape = "either";
    };
    for (const raw of lines) {
      const line = stripAnsi(String(raw === null || raw === undefined ? "" : raw));
      // "<chain> — <window> — top N by distinct minters", or "<chain> (<id>) — …"
      const title = /^\s*([a-z][a-z0-9-]*)(?:\s+\((\d+)\))?\s+—\s+(\S+)\s+—\s+top\s+\d+/i.exec(line);
      if (title) {
        endTable();
        chain = title[1].toLowerCase();
        chainId = title[2] ? Number(title[2]) : null;
        tableWindow = title[3];
        continue;
      }
      // Any ranked table about contracts, not one table's caption: `hot` prints
      // "# contract … minters", `tokens-hot` prints "# contract (full CA) … buyers",
      // and a listing table prints its own words. Requiring the word "minters" gave
      // the picker to `hot` alone, which made the other ranked actions untargetable
      // from the window. The rows are what a table is; the header is just a hint.
      // "Discovered contract addresses (full CAs, copyable)" is volume-sweep's last
      // word on the same contracts, and it is the list meant for copying: the table
      // above it truncates the symbol into the address column, so half those rows
      // cannot even be read. Like `mints`, the LAST list wins.
      if (/^\s*Discovered contract addresses/i.test(line)) {
        endTable();
        rows.length = 0;
        // The discarded table's ranks die with it, or the surviving three would be
        // numbered 04, 05, 06 and a person reading the menu would look for 01–03.
        offset = 0;
        widest = 0;
        inTable = true;
        tableShape = "either";
        continue;
      }
      if (/^\s*#\s+.*contract/i.test(line) || /^\s*contract\s+block\s+uri/i.test(line)) {
        endTable();
        inTable = true;
        // Which row shape this table prints. Only the header says it: `hot` prints
        // "mints minters cost limit", `tokens-hot` prints "buyers xfers decimals
        // flags". Reading the shape off the row instead made the token scanner's
        // xfers/decimals look like a mint/minter pair, so the menu showed
        // "8 minters · 8" for a token with 8 buyers.
        tableShape = /\bminters?\b/i.test(line) ? "pair" : /\bbuyers?\b/i.test(line) ? "count" : "either";
        continue;
      }
      // A blank line closes the open table; a row-shaped line may also OPEN one,
      // because three printers caption their rows somewhere other than a `#` header
      // (a site scan has no header at all).
      if (/^\s*$/.test(line)) {
        endTable();
        continue;
      }
      // Five printers put a contract on a line, and the shapes are matched by form
      // rather than by which command produced them, so a new table is readable
      // without editing this file:
      //   rank then address        `hot`, `tokens-hot`
      //   rank then symbol then CA `volume-sweep`
      //   `1.` / `1)` then address a site scan, and volume-sweep's copyable list
      //   address first, no rank   `drop-uri` (contract, block, uri)
      // A shape with no `#` header of its own opens the table: these printers put
      // their caption somewhere else, and a row the window cannot read is a contract
      // the operator cannot pick.
      let ranked = null;
      let address = null;
      let rest = "";
      let costOverride = null;
      let shape = null;
      let m = /^\s{1,4}(\d{1,3})\s+(0x[0-9a-fA-F]{40})(.*)$/.exec(line);
      if (m && inTable) {
        shape = "columns";
        ranked = m[1];
        address = m[2];
        rest = m[3];
      } else if ((m = /^\s{1,4}(\d{1,3})\s+(\S{1,12})\s+(0x[0-9a-fA-F]{40})(.*)$/.exec(line))) {
        shape = "symbol";
        ranked = m[1];
        address = m[3];
        rest = " " + m[2] + "    " + m[4];
      } else if ((m = /^\s{1,4}(\d{1,3})[.)]\s+(0x[0-9a-fA-F]{40})(.*)$/.exec(line))) {
        shape = "listed";
        ranked = m[1];
        address = m[2];
        rest = m[3];
      } else if ((m = /^\s{1,4}(0x[0-9a-fA-F]{40})\s+(\d+)\s+(\S.*)$/.exec(line))) {
        shape = "headline";
        address = m[1];
        rest = " " + m[3];
        costOverride = m[2];
      }
      if (!address) continue;
      if (!inTable) {
        // No caption matched, but this is unmistakably a row: open the table here so
        // the rows below it are read, and let the shape be inferred per row.
        inTable = true;
        tableShape = "either";
      }
      // What the columns after the address say. Two table shapes share these
      // printers: the NFT scanner prints mints AND minters then cost/limit, the
      // token scanner prints one count (buyers); `drop-uri` prints a block and a
      // uri, and a site scan prints a score and the evidence.
      const pair = tableShape === "count" ? null : lastIntPair(rest);
      let head = "";
      let type = "";
      let name = "";
      let tail = [];
      let count = null;
      if (shape === "symbol") {
        // volume-sweep: `<rank> <symbol> <contract> <market columns>`. The symbol is
        // what a person recognises the token by; the mcap/liquidity columns are the
        // screener's own argument and do not belong in a pick row.
        name = rest.trim().split(/\s+/)[0] || "";
      } else if (shape === "listed") {
        // `1.`/`1)` then the address: a site scan's evidence, volume-sweep's copyable
        // list. Everything after the address is what the row has to say about it.
        name = rest.replace(/^[\s·:—-]+/, "").trim();
      } else if (shape === "headline") {
        // address, block, uri — the uri is the human-meaningful half of the row.
        name = rest.trim();
      } else if (pair) {
        head = rest.slice(0, pair.index).trim();
        const words = head.split(/\s+/).filter(Boolean);
        type = words.length ? words[words.length - 1] : "";
        name = words.length > 1 ? words.slice(0, -1).join(" ") : "";
        tail = rest
          .slice(pair.index + pair.length)
          .split(/\s{2,}/)
          .map((v) => v.trim())
          .filter(Boolean);
      } else {
        // The count is the first whole number on the row, not the last: a token row
        // continues with xfers, decimals and flags, so the last number on it is the
        // number of decimals, not the number of buyers.
        const single = /(?:^|\s)(\d{1,9})(?=\s|$)/.exec(rest);
        head = (single ? rest.slice(0, single.index) : rest).trim();
        name = head;
        if (single) {
          count = Number(single[1]);
          // Everything after the count is a column, not part of the name.
          const after = rest.slice(single.index + single[0].length).trim();
          // A token table's remaining columns are xfers/decimals/flags — none of them
          // is a cost or a cap, and printing one as "cost" was wrong twice over.
          if (after && tableShape !== "count") tail = after.split(/\s{2,}/).map((v) => v.trim()).filter(Boolean);
        }
      }
      const localRank = ranked ? Number(ranked) : widest + 1;
      if (localRank > widest) widest = localRank;
      rows.push({
        // Global rank across every table in the run — what `--target` takes.
        rank: offset + localRank,
        // The number this row carries in its own table, for anyone reading along.
        localRank,
        chain,
        chainId,
        window: tableWindow,
        address,
        name,
        type,
        mints: pair ? Number(pair.mints) : null,
        minters: pair ? Number(pair.minters) : null,
        // Present only on the single-count shape (a token table's buyers).
        ...(count === null ? {} : { count }),
        cost: costOverride !== null ? costOverride : tail[0] || "",
        limit: tail[1] || "",
      });
    }
    // One row per contract: a printer that repeats a contract in a second list must
    // not give the menu two rows with one key, which would make one tick count twice.
    const seen = new Set();
    return rows.filter((r) => {
      const key = String(r.address || "").toLowerCase();
      if (!key || seen.has(key)) return false;
      seen.add(key);
      return true;
    });
  }

  /**
   * Rows of a mint-selector table: `mints` and `selectors`.
   *
   * Both print `# | selector | function | …` with the columns separated by pipes and
   * padded with spaces, so the pipes are the delimiter and the padding is noise. The
   * rank is the number the CLI's own `--select` takes — that is the whole point of
   * reading this table: a tick has to become `--select 1,3`, not a copied string.
   */
  function parseSelectorRows(lines, opts) {
    // Which table this is matters, because the two are numbered independently.
    //
    //   dispatch surface  `# | selector | function | bucket | source | probe | note`
    //   mint catalog      `# | selector | function | class | status | stage | price | note`
    //
    // `--mints --select 3` means the third row of the CATALOG. A window that offered
    // the 53 dispatch rows as picks was offering 53 ranks the flag cannot address —
    // a tick became `--select 3` and targeted a mint row that did not exist. For
    // `--mints` only the catalog is pickable; `--selectors` reports the dispatch
    // surface, and there its rows are what the menu is for.
    const catalogOnly = Boolean(opts && opts.catalogOnly);
    const rows = [];
    let inTable = false;
    for (const raw of lines) {
      const line = stripAnsi(String(raw === null || raw === undefined ? "" : raw));
      if (/^\s*#\s*\|\s*selector/i.test(line)) {
        const isCatalog = /\bclass\b/.test(line) && /\bstatus\b/.test(line);
        if (catalogOnly && !isCatalog) {
          // The dispatch surface: real information, but not something --select can
          // name. Read it, do not offer it.
          inTable = false;
          continue;
        }
        // A new header starts a new table, and the LAST one is the one that counts:
        // `--mints` prints the full selector report first and its mint-targetable
        // subset second, and `--select` numbers the subset. Reading both together
        // gave 53 rows for a 3-row menu, and ranks 1 and 3 existed in both tables —
        // so two ticks wrote `--select 1,3,1,3`.
        rows.length = 0;
        inTable = true;
        continue;
      }
      if (!inTable) continue;
      if (/^\s*$/.test(line)) {
        inTable = false;
        continue;
      }
      const m = /^\s*(\d{1,3})\s*\|\s*(0x[0-9a-fA-F]{8})\s*\|(.*)$/.exec(line);
      if (!m) continue;
      const cols = m[3].split("|").map((c) => c.trim());
      rows.push({
        kind: "selector",
        rank: Number(m[1]),
        localRank: Number(m[1]),
        selector: m[2].toLowerCase(),
        // The signature is the first column on both tables; the rest are the words
        // that table chose to put beside it.
        signature: cols[0] || "",
        cols,
        name: cols[0] || m[2],
        address: null,
      });
    }
    return rows;
  }

  /**
   * Rows of a token-id table: `snipe` ("probed tokens") and `reveal-scan`.
   *
   * `reveal-scan` numbers its rows (`1. token 12345 score …`); `snipe` does not
   * (`token 12345 listed 0.01 ETH …`), so an unnumbered row takes the next rank.
   */
  function parseTokenRows(lines) {
    const rows = [];
    for (const raw of lines) {
      const line = stripAnsi(String(raw === null || raw === undefined ? "" : raw));
      const m = /^\s*(?:(\d{1,3})\.\s*)?token\s+(\d{1,12})\b(.*)$/.exec(line);
      if (!m) continue;
      const rest = m[3].trim();
      rows.push({
        kind: "tokenId",
        rank: m[1] ? Number(m[1]) : rows.length + 1,
        localRank: m[1] ? Number(m[1]) : rows.length + 1,
        tokenId: m[2],
        name: rest,
        address: null,
      });
    }
    return rows;
  }

  /**
   * What an action reports, and what a tick means — read off the registry.
   *
   * An action that declares `pick` says it outright. The rest fall back to what the
   * form already implies: a `--target` that takes a rank list is a contract menu;
   * a positional contract field is single-pick; nothing else reports contracts.
   */
  function pickPlan(action) {
    // Declared, never inferred. An earlier version fell back to "has a target
    // field", which gave `logger` a menu of contract rows that would have written a
    // contract address into a log-file path — a control whose argv the CLI rejects.
    if (!action || !action.pick) return null;
    return action.pick;
  }

  /**
   * What the pick bar's primary action should be: act in place, or carry.
   *
   * A terminal continues with the rows it just probed — picking rank 3 mints the
   * contract that was rank 3, with the data already in hand. A window cannot: each
   * press is a fresh process. So the question is which fresh process, and there are
   * two bad answers and one good one:
   *
   *   fill   write the ticks into this action's own field and re-run it
   *          ⇒ `--hot --target 1,3` used to re-rank the market and then take ranks 1
   *            and 3 of the NEW ranking: a whole scan spent to arrive at a contract
   *            that may not be the one ticked. That is why this was not the primary
   *            press. It is now `--hot --target 0x…` — a named contract is probed by
   *            the same code a rank reaches (`targetOne`), so filling the field costs
   *            no scan and the reason for hiding it is gone.
   *   carry  start the destination on the ADDRESS  ⇒ `--mints 0x…`, which probes that
   *          contract through another feature's rails. Offered second where the
   *          action can already act on the address itself.
   *
   * `fill` is still right where the action's own field IS the next step: `--mints
   * --select 1,3` mints the selectors that were picked, and `--snipe --token-id 42`
   * snipes the token that was picked. Neither re-derives its rows.
   */
  function pickPrimary(action) {
    const plan = pickPlan(action);
    if (!plan) return null;
    const dest = (plan.then && plan.then[0]) || null;
    // The registry says which press comes first. `fill` keeps `dest` so the bar can
    // still offer the hand-off, second.
    if (plan.primary === "fill" && plan.writes) return { kind: "fill", dest, alsoFills: true };
    // A destination plus a field of its own: carry, and keep the field as the
    // operator's manual alternative.
    if (dest && plan.writes) return { kind: "carry", dest, alsoFills: true };
    // A destination and no field of its own: carrying is the only thing it can do.
    if (dest) return { kind: "carry", dest, alsoFills: false };
    // No destination: the field is the next step.
    return { kind: "fill", dest: null, alsoFills: true };
  }

  /** What an action can receive from another feature's menu, if anything. */
  function pickTarget(action) {
    return (action && action.accepts) || null;
  }

  /** The rows of the last report, parsed as whatever this action reports. */
  function reportRows(action, lines) {
    const plan = pickPlan(action);
    const kind = plan ? plan.kind : "contract";
    if (kind === "selector") {
      return parseSelectorRows(lines, { catalogOnly: Boolean(action && action.id === "mints") });
    }
    if (kind === "tokenId") return parseTokenRows(lines);
    if (kind === "phase") return parsePhaseRows(lines);
    return parseReport(lines);
  }

  /**
   * The phases of a Scatter collection, read back out of the report.
   *
   * A terminal answers "which phase?" on stdin; the window has no stdin, so the report
   * has to become something to press. Each block the CLI printed is
   *
   *     Phase 2: public
   *       Status:       LIVE — 1424 of 1427 left, 15 for this wallet
   *       Price:        0.00306 ETH × 15 per wallet
   *       You can mint: 15
   *
   * and `You can mint` is the number that decides whether a tick can mint, so it is
   * parsed rather than re-derived: the window must not disagree with the run.
   */
  function parsePhaseRows(lines) {
    const rows = [];
    let cur = null;
    const push = () => {
      if (cur) rows.push(cur);
      cur = null;
    };
    for (const raw of lines) {
      const line = stripAnsi(String(raw === null || raw === undefined ? "" : raw));
      const head = /^\s*Phase\s+(\d+):\s*(.+?)\s*$/.exec(line);
      if (head) {
        push();
        cur = {
          rank: Number(head[1]),
          index: Number(head[1]),
          name: head[2],
          status: "",
          price: "",
          canMint: null,
        };
        continue;
      }
      if (!cur) continue;
      const status = /^\s*Status:\s*(.+?)\s*$/.exec(line);
      if (status) {
        cur.status = status[1];
        continue;
      }
      const price = /^\s*Price:\s*(.+?)\s*$/.exec(line);
      if (price) {
        cur.price = price[1];
        continue;
      }
      const can = /^\s*You can mint:\s*(\d+)/.exec(line);
      if (can) cur.canMint = Number(can[1]);
    }
    push();
    // A phase that can mint is the only kind a tick can act on right now; a future one
    // is schedulable, which the status line already says in words. Nothing is hidden:
    // the sold-out phase stays on the menu, marked, because "why can't I mint that?"
    // is a question the row answers.
    return rows.map((r) => ({ ...r, usable: r.canMint === null ? false : r.canMint > 0 }));
  }

  /**
   * Does this action's target take ranks rather than an address?
   *
   * Read off the registry (`--target` is a rank list for the ranked scanners and a
   * positional address for the rest) so the picker never has to know action ids.
   */
  function targetsByRank(action) {
    const field = (action && action.fields ? action.fields : []).find((f) => f.key === "target");
    return !!(field && field.flag === "--target");
  }

  return {
    searchActions,
    argvSegments,
    fmtAgo,
    exitWord,
    sectionFor,
    groupFields,
    argvFor,
    choicePick,
    triggerFacts,
    SNIPE_TOLERANCE_PCT,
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
    parseSelectorRows,
    parseTokenRows,
    pickPlan,
    pickPrimary,
    pickTarget,
    reportRows,
    parsePhaseRows,
    parseReport,
    targetsByRank,
    ansi256To16,
    planTotals,
    parseAt,
    parseQuantity,
    priceCeiling,
    resolveWallets,
    fmtCountdown,
    fmtEth,
  };
});
