// ── A curated catalog of mint-shaped signatures ─────────────────────────────
//
// An unverified ERC-721 is the normal case, not the exception: the NULL drop on
// Ink reports 42 selector constants, 0 named by an ABI, and the one function
// anybody calls is `mint(uint256,uint256,bytes)`. Before this catalog the report
// printed that row as `unknown`, so the reader had to sample calldata by hand to
// learn that the most-called selector in the window was the mint itself.
//
// So: a small, hand-written list of signatures that mint-shaped contracts
// actually ship, hashed at runtime (`id()`), never hardcoded as selector hex.
// A keccak match is exact — the signature string is right — but the LIST is
// curated, which is why every label says "catalog" and never "verified ABI".
// Nothing here is inferred from arity, from the row's position, or from a name
// guess: a selector is either in this list or it stays unnamed.
//
// What the catalog may NOT do:
//   - override a name that came from a verified ABI (that is evidence, this is a list);
//   - call anything (naming is reading);
//   - claim a row is a function when the match could be a custom error — it can't:
//     an error would have to hash to the same four bytes, which is a collision,
//     not a coincidence, so the match does identify the signature that was hashed.
//
// Adding a signature is cheap and safe. Adding one that is WRONG is impossible
// in the sense that matters: a wrong string simply never matches.

import { id } from "ethers";

/** Where a signature came from, so a report can say what kind of name it is. */
export type CatalogFamily = "mint" | "voucher" | "allowlist" | "drop" | "mint-reads";

interface Family {
  family: CatalogFamily;
  /** What this family looks like in the wild — printed nowhere, kept for readers. */
  why: string;
  signatures: string[];
}

const FAMILIES: Family[] = [
  {
    family: "mint",
    why: "The plain shapes: quantity only, quantity + payment, or an address to mint to.",
    signatures: [
      "mint()",
      "mint(uint256)",
      "mint(uint256,uint256)",
      "mint(uint256,uint256,uint256)",
      "mint(uint256,uint256,uint256,uint256)",
      "mint(address,uint256)",
      "mint(address,uint256,uint256)",
      "mint(address,uint256,bytes)",
      "mint(address,uint256,uint256,bytes)",
      "mint(address,uint256,string)",
      "mintTo(address,uint256)",
      "mintTo(address,uint256,uint256)",
      "publicMint(uint256)",
      "publicMint(address,uint256)",
      "publicMint(uint256,uint256)",
      "publicMint(address,uint256,uint256)",
      "claim(uint256)",
      "claim(address,uint256)",
      "buy(uint256)",
      "buy(uint256,uint256)",
      "purchase(uint256)",
      "reserve(uint256)",
      "reserve(address,uint256)",
      "ownerMint(address,uint256)",
      "teamMint(address,uint256)",
      "airdrop(address[],uint256)",
      "airdrop(address[],uint256[])",
    ],
  },
  {
    family: "voucher",
    why:
      "Per-wallet server vouchers. `mint(uint256,uint256,bytes)` is (price, expiry, signature) and " +
      "is what the NULL-style challenge drops actually serve.",
    signatures: [
      "mint(uint256,uint256,bytes)",
      "mint(uint256,bytes)",
      "mint(bytes)",
      "mint(bytes32,bytes)",
      "mint(uint256,uint256,bytes32)",
      "mint(uint256,uint256,bytes,bytes)",
      "mint(uint256,bytes,bytes)",
      "mint(uint256,uint64,bytes)",
      "mint(uint64,uint40,bytes)",
      "mint(uint256,uint256,uint256,bytes)",
      "mint(uint256,uint256,uint256,uint256,bytes)",
      "mint(address,uint256,uint256,uint256,bytes)",
      "mintWithSignature(uint256,bytes)",
      "mintWithSignature(uint256,uint256,bytes)",
      "mintWithSig(uint256,bytes)",
      "signatureMint(uint256,bytes)",
      "signatureMint(uint256,uint256,bytes)",
      "voucherMint(uint256,bytes)",
      "redeem(uint256,bytes)",
      "redeem(bytes)",
      "redeem(uint256,bytes32)",
    ],
  },
  {
    family: "allowlist",
    why: "Merkle proofs: the `bytes32[]` is the proof, sometimes followed by a signature.",
    signatures: [
      "mint(uint256,bytes32[])",
      "mint(uint256,uint256,bytes32[])",
      "mint(address,uint256,bytes32[])",
      "mint(uint256,bytes32[],bytes)",
      "mint(uint256,uint256,bytes32[],bytes)",
      "whitelistMint(uint256,bytes32[])",
      "whitelistMint(uint256,bytes32[],bytes)",
      "whitelistMint(uint256)",
      "allowlistMint(uint256,bytes32[])",
      "allowlistMint(uint256,bytes32[],bytes)",
      "presaleMint(uint256,bytes32[])",
      "preSaleMint(uint256,bytes32[])",
      "privateMint(uint256,bytes32[])",
      "ogMint(uint256,bytes32[])",
      "holderMint(uint256)",
      "claim(uint256,bytes32[])",
      "claim(uint256,uint256,bytes32[])",
      "claim(uint256,bytes32[],bytes)",
    ],
  },
  {
    family: "drop",
    why: "SeaDrop and marketplace entrypoints, which are sized by their NFT contract.",
    signatures: [
      "mintPublic(address,address,address,uint256)",
      "mintPublic(address,address,address,uint256,uint256)",
      "mintSigned(address,address,address,uint256,bytes)",
      "mintAllowedTokenHolder(address,address,address,uint256,address)",
      "mintAllowedTokenHolder(address,address,address,uint256,address,bytes32[])",
      "mintSeaDrop(address,address,address,uint256)",
      "fulfillBasicOrder(tuple)",
      "fulfillAvailableOrders(tuple[],tuple[],bytes32,address)",
    ],
  },
  {
    family: "mint-reads",
    why:
      "Read-only getters that make the rest of a report legible: what the mint costs and what is left.",
    signatures: [
      "mintPrice()",
      "MINT_PRICE()",
      "PRICE()",
      "cost()",
      "getMintPrice()",
      "mintPriceFor(address)",
      "maxSupply()",
      "maxMints()",
      "maxPerWallet()",
      "totalMinted()",
      "mintedCount()",
      "numberMinted(address)",
      "mintOpen()",
      "saleActive()",
      "isMintActive()",
      "baseURI()",
      "setBaseURI(string)",
      "tokenURI(uint256,uint256)",
      "contractURI()",
      "withdraw()",
      "withdraw(address)",
      "setMintPrice(uint256)",
      "setSaleActive(bool)",
    ],
  },
];

/** Every curated signature, flattened. Order matters only for documentation. */
export const MINT_SIGNATURE_CATALOG: readonly string[] = FAMILIES.flatMap((f) => f.signatures);

const FAMILY_OF = new Map<string, CatalogFamily>(
  FAMILIES.flatMap((f) => f.signatures.map((sig) => [sig, f.family] as const))
);

/**
 * selector → signature, hashed at runtime.
 *
 * Duplicates are dropped with the FIRST occurrence kept, so a signature that
 * appears in two families cannot change a label depending on iteration order
 * (the test pins that the list has no duplicates at all).
 */
const BY_SELECTOR = new Map<string, string>();
for (const sig of MINT_SIGNATURE_CATALOG) {
  const sel = id(sig).slice(0, 10).toLowerCase();
  if (!BY_SELECTOR.has(sel)) BY_SELECTOR.set(sel, sig);
}
export const CATALOG_SIZE = BY_SELECTOR.size;

/** The curated name for a selector, or null. Case-insensitive; never guesses. */
export function catalogName(selector: string): string | null {
  if (typeof selector !== "string") return null;
  return BY_SELECTOR.get(selector.trim().toLowerCase()) ?? null;
}

/** Which family a curated signature belongs to, for reports that want to group. */
export function catalogFamily(signature: string): CatalogFamily | null {
  return FAMILY_OF.get(signature) ?? null;
}
