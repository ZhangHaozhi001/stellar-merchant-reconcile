# Stellar Merchant Reconcile

Receipt reconciliation for small merchants who accept Stellar payments.
You list the invoices you expect (memo, amount, asset); the tool pulls the
payments that actually arrived, matches them, and explains **every**
discrepancy instead of silently dropping it: underpayments, missing
payments, and payments with unknown memos each get a named row in a CSV
audit trail. The report's SHA-256 can be anchored on-chain in the
merchant account's data entries, so an exported report can later be
checked against the chain.

Built for Stellar Hacks: Full Orbit (DoraHacks). Status: working testnet
end-to-end demo (below). No mainnet funds, no custody, no Soroban
contract — the product is the reconciliation layer on top of ordinary
Stellar payments, which is where merchants actually lose track of money.

## Run it

Requires Node.js 20+.

```sh
npm install
npm start            # the one demo command: full testnet run below
npm test             # 10 engine tests, synthetic fixtures, no network
```

No environment variables or secrets are needed. `npm run demo:testnet`
is the same demo command under an explicit name.

One demo run: generates fresh isolated payer + merchant testnet keypairs
(secrets go only to the gitignored `.testnet-keys.json`, mode 0600, never
printed; `--reuse` reuses them), funds both via Friendbot, sends three
real testnet payments (exact invoice, underpayment, unknown memo; a
third invoice, INV-3, is left unpaid), fetches the merchant's incoming payments
back from Horizon with their transaction memos, reconciles, asserts the
expected outcome, anchors the CSV report hash on-chain via `manageData`,
and writes `evidence/testnet-evidence.json` + `evidence/reconciliation.csv`.

<!-- EVIDENCE:START -->
## Verified testnet evidence (2026-12-14, in-submission-window run)

Merchant `GDC3ASC57ELVEOF44HYEXXBMP6U5W2BP3XMVYJHUNKHEQN4C7YN22HRK`,
payer `GCBYZJSPQENBE22TEGGB6J3W7WCSLQNZT5FGK3IT4SMRJJ3PKF5UMHW4`.
Full record in `evidence/testnet-evidence.json`; verify any hash at
`https://stellar.expert/explorer/testnet/tx/<hash>` or
`https://horizon-testnet.stellar.org/transactions/<hash>`.

| What | Tx hash | Ledger |
|---|---|---|
| INV-1 exact 10 XLM, memo `order-1` | `f7b9e754f57a4cb46419b0ac19553c90254c59ffb661de2ed34ac8bcfbc9ef40` | 6253484 |
| INV-2 underpaid 24/25 XLM, memo `order-2` | `d7bfab94dc2173e0c2f9ea3c418eef753ad4a2ad6a68466c10d0b4023eed3b55` | 6253485 |
| Unknown memo `mystery-9`, 3 XLM | `d2995b8e3ff2d15992f7408378a705be6f3d250799750ffa522e1a4179b0af3a` | 6253486 |
| Report hash anchor (`manageData`) | `1c7e22ba3b20eb45cc7c91497b27a10e386d0a8f2bc9aa17abd4f88ab0a5f277` | 6253487 |

Reconciliation outcome: INV-1 matched; INV-2 `amount-or-asset-mismatch`;
INV-3 `missing-payment`; `mystery-9` `unmatched-payment`. Report SHA-256
`53026a1951f2a8e22bd4554033951404358b7c57648ecd349de7791a48eabd1e` is stored
in the merchant account data entry `recon-report-sha256`.
<!-- EVIDENCE:END -->

## Matching rules

- Amounts are decimal strings compared as exact 7-decimal fixed-point
  integers (stroops, BigInt). Empty / zero / signed / exponent / comma /
  sub-stroop (>7 decimals) / non-string amounts are rejected as
  `invalid-amount`, never rounded or matched.
- Missing or duplicated invoice/payment ids are rejected before matching
  (`missing-id` / `duplicate-id`) — a repeated id can never silently
  overwrite or consume another record.
- Phase 1 matches every exact memo+asset+amount pair globally, so shared
  memos cannot steal another invoice's exact payment depending on order.
- Phase 2 explains leftovers: same-memo leftover payment =
  `amount-or-asset-mismatch` (same asset preferred, then smallest exact
  difference), no same-memo payment = `missing-payment`, leftover payment
  = `unmatched-payment`. CSV export keeps one row per outcome.

## Layout

- `reconcile.mjs` — the engine (no dependencies, no network).
- `test/reconcile.test.mjs` — 10 tests incl. duplicate-memo ordering,
  1-stroop differences, invalid amounts, duplicate/missing ids.
- `testnet-demo.mjs` — Horizon/Friendbot wiring. Horizon access uses
  global `fetch` (honours environment proxies, generous timeout); the
  Stellar SDK is used only for offline key handling, transaction
  building and signing. A submit that times out is checked on-chain by
  its pre-known hash before any retry, so payments are never doubled.
- `evidence/` — output of the verified run above.

## Not yet done

Mainnet mode, non-native asset trustlines in the demo (engine already
matches any asset code) and a merchant-facing UI. No mock is presented as working: anything not listed as
verified above does not exist yet.
