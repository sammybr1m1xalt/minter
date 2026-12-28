# Wallet files and encryption

[← Back to the README](../README.md)

---

## Encrypting the wallet file

`npm start -- wallet encrypt` wraps the file in an authenticated envelope:
scrypt derives a key from a passphrase (2^17 × r=8, the OWASP recommendation),
and AES-256-GCM encrypts the previous contents unchanged. The plaintext format
and the encrypted one have the same shape underneath, so an old unencrypted
file keeps loading and `wallet decrypt` restores it byte-for-byte.

```bash
npm start -- wallet status      # plaintext / encrypted / absent
npm start -- wallet encrypt
npm start -- wallet decrypt
```

`wallets` (plural) and `--wallet` (dashed) are both accepted. Neither is
`--wallets`, which is the mint flag that selects *which* wallets to mint with
and takes `all | N | 1,3,4`.

The verb alone works too — `npm start -- decrypt` is a file operation. These are
not mint targets: `decrypt` is never treated as a collection name, never gets
resolved to a contract, and never asks which chain it belongs on, because a
wallet file holds keys and a key is not tied to a network. A stray mint flag on
one of them (`decrypt --wallets all`) is noted and ignored rather than obeyed.

The file holds keys in any of these shapes — a bare array, or an object with a
`wallets` array whose entries are either strings or `{ "pk": ... }` /
`{ "privateKey": ... }`:

```json
["0xabc…", "0xdef…"]
```
```json
{ "wallets": [{ "pk": "0xabc…" }, { "privateKey": "0xdef…" }] }
```

Keys are `0x`-prefixed 32-byte hex. Duplicates are dropped by address. An entry
that is not a valid key is reported by `wallet status` rather than silently
skipped. The file is read from the working directory, or from `WALLETS_FILE`.
The passphrase is asked once per interactive session, or read from
`WALLETS_PASSPHRASE` for headless runs. It is never stored, never printed, and
never taken as a command-line flag — a flag would sit in your shell history and
in `ps` output for the life of the process.

What it buys you, stated plainly: the file is unreadable if it leaks on its own
— a backup, a stray `scp`, an accidental commit. A passphrase written in `.env`
next to the file does **not** protect against anyone who already has your home
directory. And it does not cover `PRIVATE_KEY` / `PRIVATE_KEYS` in `.env` itself
— those are read raw, so move them into an encrypted wallet file rather than
keeping both.

An encrypted file with no passphrase available is reported rather than silently
yielding zero wallets: the run log says so, `--doctor` says "wallet file is
encrypted and no passphrase is available" instead of "none loaded", and the
keys supplied through the environment still load.

### The wallet is reached for when the run needs it, not before

A run does its reading first — the ranking, the selector report, the listing
prices — and only then loads the wallet it would sign with. If the file is
encrypted and this process holds no passphrase, that is an outcome with a name,
not a crash:

```
❌ No wallet could be loaded from wallets.json — nothing was sent.
  Unlock it and run again: set WALLETS_PASSPHRASE, pass --wallets to pick a
  wallet, or type the passphrase in the window's wallet readout when the run asks.
```

The command exits **3** for this case (every other pre-send refusal stays at 2),
so a wrapper can tell "the wallet was locked" from "the run refused". Nothing is
prompted for on a closed stdin: a child with no terminal is never asked a
question it cannot hear — the CLI says what is missing and stops. In the window
that exit code opens the passphrase popover by itself, with the run's output still
on screen; unlock, then hold the bar again.

