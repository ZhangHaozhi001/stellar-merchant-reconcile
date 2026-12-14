// End-to-end Stellar testnet demo for merchant receipt reconciliation.
//
// What it does, with zero real money (testnet only, Friendbot-funded):
//   1. Generates fresh isolated payer + merchant keypairs (or reuses
//      .testnet-keys.json with --reuse). Secrets are written only to that
//      gitignored file with mode 0600 and never printed.
//   2. Funds both accounts via Friendbot.
//   3. Payer sends three real testnet payments to the merchant:
//      exact invoice payment, underpayment, and an unknown-memo payment.
//      A third invoice (INV-3) is deliberately left unpaid.
//   4. Fetches the merchant's incoming payments back from Horizon
//      (joining each payment to its transaction memo), runs the
//      reconciliation engine, and asserts the expected outcome.
//   5. Anchors the SHA-256 of the CSV audit trail on-chain in the
//      merchant account's data entries (manageData), so the report a
//      merchant exports can later be checked against the chain.
//   6. Writes evidence/testnet-evidence.json + evidence/reconciliation.csv
//      with every transaction hash for judge verification.
//
// Run: npm run demo:testnet
import { Account, Keypair, Networks, TransactionBuilder, Operation, Asset, Memo, BASE_FEE } from '@stellar/stellar-sdk';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { reconcile, toCsv } from './reconcile.mjs';

const HORIZON = process.env.STELLAR_HORIZON_URL ?? 'https://horizon-testnet.stellar.org';
const FRIENDBOT = process.env.STELLAR_FRIENDBOT_URL ?? 'https://friendbot.stellar.org';
// Horizon access goes through global fetch on purpose: the SDK's bundled
// HTTP client has a short proxy-tunnel timeout that fails on slow egress,
// while fetch honours the environment proxy and a generous abort timeout.
// The SDK is used only for offline key handling, transaction building and
// signing; nothing secret ever leaves this process.
async function horizonJson(path, options = {}) {
  const res = await fetch(`${HORIZON}${path}`, { ...options, signal: AbortSignal.timeout(90000) });
  const body = await res.json().catch(() => ({}));
  if (!res.ok) {
    const err = new Error(`Horizon ${options.method ?? 'GET'} ${path} HTTP ${res.status}: ${body.title ?? ''} ${JSON.stringify(body.extras?.result_codes ?? '')}`);
    err.status = res.status;
    throw err;
  }
  return body;
}
async function loadAccount(publicKey) {
  const body = await horizonJson(`/accounts/${publicKey}`);
  return { account: new Account(publicKey, body.sequence), balances: body.balances };
}
async function submit(tx) {
  try {
    return await horizonJson('/transactions', {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ tx: tx.toXDR() }),
    });
  } catch (e) {
    // A timed-out submit may still have landed. The hash is known before
    // submission, so check the chain before treating it as a failure or
    // retrying (a blind retry would only earn tx_bad_seq).
    const hash = tx.hash().toString('hex');
    try {
      const landed = await horizonJson(`/transactions/${hash}`);
      console.log(`  submit reported ${e.message} but tx ${hash} is on-chain; continuing`);
      return landed;
    } catch { throw e; }
  }
}
const KEYS_FILE = new URL('./.testnet-keys.json', import.meta.url);

async function retry(label, fn, tries = 4) {
  let last;
  for (let i = 1; i <= tries; i++) {
    try { return await fn(); } catch (e) {
      last = e;
      if (e.status && e.status < 500 && e.status !== 429) throw e; // real answer, not transient
      console.log(`  retry ${label} (${i}/${tries}): ${e.message}`);
      await new Promise(r => setTimeout(r, 3000 * i));
    }
  }
  throw last;
}

function loadOrCreateKeys() {
  if (process.argv.includes('--reuse') && existsSync(KEYS_FILE)) {
    const saved = JSON.parse(readFileSync(KEYS_FILE, 'utf8'));
    return { payer: Keypair.fromSecret(saved.payerSecret), merchant: Keypair.fromSecret(saved.merchantSecret), reused: true };
  }
  const payer = Keypair.random();
  const merchant = Keypair.random();
  writeFileSync(KEYS_FILE, JSON.stringify({
    network: 'testnet', createdAt: new Date().toISOString(),
    payerPublic: payer.publicKey(), payerSecret: payer.secret(),
    merchantPublic: merchant.publicKey(), merchantSecret: merchant.secret(),
  }, null, 2) + '\n', { mode: 0o600 });
  return { payer, merchant, reused: false };
}

async function ensureFunded(kp, label) {
  try {
    const acct = await retry(`load ${label}`, () => loadAccount(kp.publicKey()));
    const xlm = acct.balances.find(b => b.asset_type === 'native')?.balance;
    console.log(`${label} already funded: ${kp.publicKey()} balance ${xlm} XLM (testnet)`);
    return;
  } catch (e) {
    if (e.status !== 404) throw e;
  }
  console.log(`funding ${label} via Friendbot: ${kp.publicKey()}`);
  const res = await retry(`friendbot ${label}`, async () => {
    const r = await fetch(`${FRIENDBOT}/?addr=${encodeURIComponent(kp.publicKey())}`, { signal: AbortSignal.timeout(90000) });
    if (!r.ok && r.status !== 400) throw new Error(`friendbot HTTP ${r.status}`);
    return r;
  });
  const body = await res.json().catch(() => ({}));
  console.log(`  friendbot tx: ${body.hash ?? '(already funded / no hash returned)'}`);
  await retry(`confirm ${label}`, () => loadAccount(kp.publicKey()));
}

async function sendPayment(payer, merchant, amount, memo) {
  const { account } = await retry('load payer', () => loadAccount(payer.publicKey()));
  const tx = new TransactionBuilder(account, { fee: BASE_FEE, networkPassphrase: Networks.TESTNET })
    .addOperation(Operation.payment({ destination: merchant.publicKey(), asset: Asset.native(), amount }))
    .addMemo(Memo.text(memo))
    .setTimeout(180)
    .build();
  tx.sign(payer);
  const result = await retry(`submit ${memo}`, () => submit(tx));
  console.log(`  paid ${amount} XLM memo=${memo} tx=${result.hash} ledger=${result.ledger}`);
  return { memo, amount, hash: result.hash, ledger: result.ledger };
}

async function fetchMerchantPayments(merchant, payer) {
  const page = await retry('merchant payments', () =>
    horizonJson(`/accounts/${merchant.publicKey()}/payments?limit=50&order=desc`));
  const payments = [];
  for (const rec of page._embedded.records) {
    if (rec.type !== 'payment' || rec.to !== merchant.publicKey() || rec.from !== payer.publicKey()) continue;
    const tx = await retry('tx memo lookup', () => horizonJson(`/transactions/${rec.transaction_hash}`));
    payments.push({
      id: rec.transaction_hash,
      memo: tx.memo_type === 'text' ? tx.memo : '',
      amount: rec.amount,
      asset: rec.asset_type === 'native' ? 'XLM' : rec.asset_code,
    });
  }
  return payments.reverse();
}

async function anchorReportHash(merchant, csv) {
  const digest = createHash('sha256').update(csv).digest('hex'); // 64 chars = manageData value limit
  const { account } = await retry('load merchant', () => loadAccount(merchant.publicKey()));
  const tx = new TransactionBuilder(account, { fee: BASE_FEE, networkPassphrase: Networks.TESTNET })
    .addOperation(Operation.manageData({ name: 'recon-report-sha256', value: digest }))
    .addMemo(Memo.text('recon-anchor'))
    .setTimeout(180)
    .build();
  tx.sign(merchant);
  const result = await retry('submit anchor', () => submit(tx));
  console.log(`  anchored report sha256=${digest} tx=${result.hash} ledger=${result.ledger}`);
  return { sha256: digest, hash: result.hash, ledger: result.ledger };
}

const { payer, merchant, reused } = loadOrCreateKeys();
console.log(`network=testnet horizon=${HORIZON} keys=${reused ? 'reused' : 'fresh isolated'}`);
await ensureFunded(payer, 'payer');
await ensureFunded(merchant, 'merchant');

const invoices = [
  { id: 'INV-1', memo: 'order-1', amount: '10', asset: 'XLM' },
  { id: 'INV-2', memo: 'order-2', amount: '25', asset: 'XLM' },
  { id: 'INV-3', memo: 'order-3', amount: '7.5', asset: 'XLM' },
];
console.log('sending testnet payments (INV-3 deliberately unpaid):');
const sent = [];
sent.push(await sendPayment(payer, merchant, '10', 'order-1'));      // exact
sent.push(await sendPayment(payer, merchant, '24', 'order-2'));      // underpaid by 1
sent.push(await sendPayment(payer, merchant, '3', 'mystery-9'));     // unknown memo

const payments = await fetchMerchantPayments(merchant, payer);
console.log(`fetched ${payments.length} incoming payments from Horizon`);
const result = reconcile(invoices, payments);
const csv = toCsv(result);
console.log(csv);

const kinds = result.issues.map(i => i.kind).sort();
const expected = ['amount-or-asset-mismatch', 'missing-payment', 'unmatched-payment'];
if (result.matched.length !== 1 || result.matched[0].invoice !== 'INV-1' ||
    JSON.stringify(kinds) !== JSON.stringify(expected)) {
  console.error('ASSERTION FAILED: reconciliation outcome differs from the demo scenario');
  process.exit(1);
}
console.log('reconciliation outcome as expected: 1 matched, mismatch + missing + unmatched explained');

const anchor = await anchorReportHash(merchant, csv);

mkdirSync(new URL('./evidence/', import.meta.url), { recursive: true });
const evidence = {
  network: 'stellar-testnet',
  generatedAt: new Date().toISOString(),
  horizon: HORIZON,
  payer: payer.publicKey(),
  merchant: merchant.publicKey(),
  invoices,
  paymentTransactions: sent.map(s => ({ ...s, explorer: `https://stellar.expert/explorer/testnet/tx/${s.hash}` })),
  fetchedPayments: payments,
  reconciliation: result,
  reportAnchor: { ...anchor, explorer: `https://stellar.expert/explorer/testnet/tx/${anchor.hash}`,
    accountDataKey: 'recon-report-sha256' },
};
writeFileSync(new URL('./evidence/testnet-evidence.json', import.meta.url),
  JSON.stringify(evidence, null, 2) + '\n');
writeFileSync(new URL('./evidence/reconciliation.csv', import.meta.url), csv);
console.log('evidence written: evidence/testnet-evidence.json, evidence/reconciliation.csv');
