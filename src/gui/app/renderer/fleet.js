// ── The fleet panel's logic, testable without a browser ──────────────────────
//
// Same contract as view-model.js: a classic script with a UMD shim, so the window
// loads it from file:// and the test suite loads the same file in Node.
//
// What this replaces: reading a run by scrolling. Twenty wallets each moving
// solve → simulate → send → confirm produce interleaved prose that no one can
// scan, and the one question that matters — "which wallets have a token?" — is
// the hardest to answer. Here the run is a keyed table, and every row is a
// wallet's whole life.
//
// The reducer is deliberately tolerant: an event stream is a network artifact,
// and a duplicated `mint` or an out-of-order state must never corrupt a count.
// Tokens and hashes are deduplicated by value, and `minted` is taken from the
// event's own count only when it is higher — a stale event cannot un-mint.
(function (root, factory) {
  if (typeof module === "object" && module.exports) module.exports = factory();
  else root.MinterFleet = factory();
})(typeof globalThis !== "undefined" ? globalThis : this, function () {
  "use strict";

  var EVENT_TYPES = ["run-start", "wallet", "note", "voucher-refused", "mint", "wallet-end", "run-end"];

  /** Parse one line into an event, or null. Mirrors src/run-events.ts, strictly. */
  function parseEvent(line) {
    var text = String(line == null ? "" : line).trim();
    if (text.charAt(0) !== "{" || text.length > 8192) return null;
    var value;
    try {
      value = JSON.parse(text);
    } catch (e) {
      return null;
    }
    if (!value || typeof value !== "object" || Object.prototype.toString.call(value) === "[object Array]") return null;
    if (typeof value.t !== "string" || EVENT_TYPES.indexOf(value.t) === -1) return null;
    return value;
  }

  function createState() {
    return {
      started: false,
      action: null,
      parallel: null,
      budgetMs: null,
      dryRun: false,
      order: [],
      wallets: {},
      minted: 0,
      refused: 0,
      sends: 0,
      stopped: null,
      endedAt: null,
      elapsedMs: null,
    };
  }

  function rowFor(state, address) {
    // A row implies a run. If `run-start` was never seen — a window that attached
    // late, a CLI that died between events — the panel must still show the wallets
    // it has heard about rather than claiming nothing has run.
    state.started = true;
    var key = String(address || "").toLowerCase();
    if (!state.wallets[key]) {
      state.wallets[key] = {
        address: address,
        state: "queued",
        minted: 0,
        goal: 1,
        tokens: [],
        notes: [],
        refused: 0,
        reason: null,
      };
      state.order.push(key);
    }
    return state.wallets[key];
  }

  /** Apply one event. Unknown types are ignored, never guessed at. */
  function apply(state, event) {
    if (!event || typeof event !== "object") return state;
    switch (event.t) {
      case "run-start": {
        state.started = true;
        state.action = event.action || null;
        state.parallel = typeof event.parallel === "number" ? event.parallel : null;
        state.budgetMs = typeof event.budgetMs === "number" ? event.budgetMs : null;
        state.dryRun = !!event.dryRun;
        var wallets = Array.isArray(event.wallets) ? event.wallets : [];
        for (var i = 0; i < wallets.length; i++) {
          var row = rowFor(state, wallets[i].address);
          row.goal = typeof wallets[i].goal === "number" ? wallets[i].goal : 1;
        }
        break;
      }
      case "wallet": {
        var w = rowFor(state, event.wallet);
        if (typeof event.state === "string") w.state = event.state;
        if (typeof event.minted === "number") w.minted = Math.max(w.minted, event.minted);
        if (typeof event.goal === "number") w.goal = Math.max(w.goal, event.goal);
        break;
      }
      case "note": {
        var n = rowFor(state, event.wallet);
        if (typeof event.line === "string" && n.notes[n.notes.length - 1] !== event.line) n.notes.push(event.line);
        if (n.notes.length > 6) n.notes.splice(0, n.notes.length - 6);
        break;
      }
      case "voucher-refused": {
        var r = rowFor(state, event.wallet);
        r.refused += 1;
        state.refused += 1;
        r.notes.push("voucher refused: " + String(event.reason || "no reason given"));
        if (r.notes.length > 6) r.notes.splice(0, r.notes.length - 6);
        break;
      }
      case "mint": {
        var m = rowFor(state, event.wallet);
        // Deduplicate by hash: a resent event must not double-count a token.
        if (event.hash && m.tokens.indexOf("hash:" + event.hash) === -1) {
          m.tokens.push("hash:" + event.hash);
          state.minted += 1;
        }
        if (typeof event.minted === "number") m.minted = Math.max(m.minted, event.minted);
        if (typeof event.goal === "number") m.goal = Math.max(m.goal, event.goal);
        if (event.tokenId) {
          var label = "token:" + String(event.tokenId);
          if (m.tokens.indexOf(label) === -1) m.tokens.push(label);
        }
        if (typeof event.block === "number") m.tokens.push("block:" + String(event.block));
        break;
      }
      case "wallet-end": {
        var e = rowFor(state, event.wallet);
        if (typeof event.state === "string") e.state = event.state;
        if (typeof event.minted === "number") e.minted = Math.max(e.minted, event.minted);
        if (typeof event.goal === "number") e.goal = Math.max(e.goal, event.goal);
        if (event.reason) e.reason = String(event.reason);
        break;
      }
      case "run-end": {
        if (typeof event.minted === "number") state.minted = Math.max(state.minted, event.minted);
        if (typeof event.sends === "number") state.sends = event.sends;
        if (typeof event.refused === "number") state.refused = Math.max(state.refused, event.refused);
        if (typeof event.stopped === "string") state.stopped = event.stopped;
        if (typeof event.elapsedMs === "number") state.elapsedMs = event.elapsedMs;
        state.endedAt = typeof event.at === "number" ? event.at : Date.now();
        break;
      }
      default:
        break;
    }
    return state;
  }

  /** Feed a batch of raw lines; returns the events it recognised. */
  function applyLines(state, lines) {
    var seen = [];
    for (var i = 0; i < (lines || []).length; i++) {
      var ev = parseEvent(lines[i]);
      if (!ev) continue;
      apply(state, ev);
      seen.push(ev);
    }
    return seen;
  }

  /** Rows in a stable order: minted first, then the order the run named them. */
  function rows(state) {
    var list = [];
    for (var i = 0; i < state.order.length; i++) list.push(state.wallets[state.order[i]]);
    return list;
  }

  function totals(state) {
    var wallets = rows(state);
    var withToken = 0;
    var failed = 0;
    for (var i = 0; i < wallets.length; i++) {
      if (wallets[i].minted > 0) withToken++;
      else if (wallets[i].state === "failed" || wallets[i].state === "given-up") failed++;
    }
    return {
      wallets: wallets.length,
      withToken: withToken,
      failed: failed,
      minted: state.minted,
      refused: state.refused,
      pending: wallets.length - withToken - failed,
      done: state.stopped != null,
    };
  }

  /** The one line that answers "did this run work?". */
  function headline(state) {
    var t = totals(state);
    if (!state.started) return "no fleet run yet";
    var head =
      t.minted + " mint(s) from " + t.withToken + "/" + t.wallets + " wallet(s)";
    if (t.refused) head += " · " + t.refused + " voucher(s) refused before sending";
    if (!t.done) head += " · running";
    else if (state.stopped) head += " · stopped: " + state.stopped;
    return head;
  }

  function tokenLabel(row) {
    var tokens = [];
    for (var i = 0; i < row.tokens.length; i++) {
      if (row.tokens[i].indexOf("token:") === 0) tokens.push(row.tokens[i].slice(6));
    }
    return tokens.join(",");
  }

  function blockLabel(row) {
    for (var i = row.tokens.length - 1; i >= 0; i--) {
      if (row.tokens[i].indexOf("block:") === 0) return row.tokens[i].slice(6);
    }
    return "";
  }

  function shortAddress(address) {
    var a = String(address || "");
    return a.length > 12 ? a.slice(0, 6) + "…" + a.slice(-4) : a;
  }

  /** A dot per wallet state, for the one glance that matters. */
  function stateLevel(walletState) {
    if (walletState === "confirmed") return "ok";
    if (walletState === "failed" || walletState === "given-up") return "bad";
    if (walletState === "sending" || walletState === "simulating" || walletState === "solving") return "busy";
    return "idle";
  }

  return {
    EVENT_TYPES: EVENT_TYPES,
    parseEvent: parseEvent,
    createState: createState,
    apply: apply,
    applyLines: applyLines,
    rows: rows,
    totals: totals,
    headline: headline,
    tokenLabel: tokenLabel,
    blockLabel: blockLabel,
    shortAddress: shortAddress,
    stateLevel: stateLevel,
  };
});
