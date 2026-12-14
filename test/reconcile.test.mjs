import { test } from 'node:test';
import assert from 'node:assert/strict';
import { reconcile, toCsv } from '../reconcile.mjs';

// Synthetic fixture only — no real Stellar transactions.
const invoices = [
  { id: 'INV-1', memo: 'order-1', amount: '10.00', asset: 'USDC' },
  { id: 'INV-2', memo: 'order-2', amount: '25.00', asset: 'USDC' },
  { id: 'INV-3', memo: 'order-3', amount: '7.50', asset: 'XLM' },
];
const payments = [
  { id: 'tx-a', memo: 'order-1', amount: '10', asset: 'USDC' },
  { id: 'tx-b', memo: 'order-2', amount: '24.00', asset: 'USDC' },
  { id: 'tx-c', memo: 'mystery', amount: '3', asset: 'XLM' },
];

test('exact match, mismatch explained, missing and unmatched flagged', () => {
  const r = reconcile(invoices, payments);
  assert.deepEqual(r.matched, [{ invoice: 'INV-1', payment: 'tx-a' }]);
  assert.deepEqual(r.issues.map(i => i.kind),
    ['amount-or-asset-mismatch', 'missing-payment', 'unmatched-payment']);
  assert.equal(r.summary.matched, 1);
});
test('csv export has header and one row per outcome', () => {
  const lines = toCsv(reconcile(invoices, payments)).trim().split('\n');
  assert.equal(lines.length, 5);
  assert.match(lines[0], /invoice/);
});
test('empty inputs reconcile cleanly', () => {
  assert.deepEqual(reconcile([], []).summary, { invoices: 0, matched: 0, issues: 0 });
});

test('duplicate memo: exact match wins regardless of invoice order', () => {
  const invs = [
    { id: 'INV-10', memo: 'same', amount: '10', asset: 'USDC' },
    { id: 'INV-20', memo: 'same', amount: '20', asset: 'USDC' },
  ];
  const pays = [{ id: 'tx-20', memo: 'same', amount: '20.0000000', asset: 'USDC' }];
  for (const order of [invs, [...invs].reverse()]) {
    const r = reconcile(order, pays);
    assert.deepEqual(r.matched, [{ invoice: 'INV-20', payment: 'tx-20' }]);
    assert.deepEqual(r.issues.map(i => [i.invoice, i.kind]), [['INV-10', 'missing-payment']]);
  }
});

test('large amounts differing by one stroop do not match', () => {
  const r = reconcile(
    [{ id: 'INV-BIG', memo: 'big', amount: '2000000000.0000000', asset: 'XLM' }],
    [{ id: 'tx-big', memo: 'big', amount: '2000000000.0000001', asset: 'XLM' }]);
  assert.equal(r.matched.length, 0);
  assert.equal(r.issues[0].kind, 'amount-or-asset-mismatch');
});

test('empty, zero, sub-stroop and non-string amounts are rejected, not matched', () => {
  const r = reconcile(
    [{ id: 'INV-E', memo: 'e', amount: '', asset: 'XLM' },
     { id: 'INV-Z', memo: 'z', amount: '0.0000000', asset: 'XLM' },
     { id: 'INV-S', memo: 's', amount: '1.00000001', asset: 'XLM' }],
    [{ id: 'tx-e', memo: 'e', amount: '', asset: 'XLM' },
     { id: 'tx-n', memo: 'n', amount: 10, asset: 'XLM' }]);
  assert.equal(r.matched.length, 0);
  assert.deepEqual(r.issues.map(i => i.kind),
    ['invalid-amount', 'invalid-amount', 'invalid-amount', 'invalid-amount', 'invalid-amount']);
});

test('duplicate invoice ids are all rejected, never silently dropped (both orders)', () => {
  const invs = [
    { id: 'a', memo: 'same', amount: '10', asset: 'USDC' },
    { id: 'a', memo: 'same', amount: '20', asset: 'USDC' },
  ];
  const pays = [{ id: 'tx-20', memo: 'same', amount: '20', asset: 'USDC' }];
  for (const order of [invs, [...invs].reverse()]) {
    const r = reconcile(order, pays);
    assert.equal(r.summary.invoices, 2);
    assert.equal(r.matched.length, 0);
    assert.deepEqual(r.issues.map(i => i.kind),
      ['duplicate-id', 'duplicate-id', 'unmatched-payment']);
  }
});

test('duplicate payment ids are all rejected, never consume each other (both orders)', () => {
  const invs = [{ id: 'INV-1', memo: 'same', amount: '20', asset: 'USDC' }];
  const pays = [
    { id: 'tx', memo: 'same', amount: '10', asset: 'USDC' },
    { id: 'tx', memo: 'same', amount: '20', asset: 'USDC' },
  ];
  for (const order of [pays, [...pays].reverse()]) {
    const r = reconcile(invs, order);
    assert.equal(r.matched.length, 0);
    assert.deepEqual(r.issues.map(i => i.kind),
      ['duplicate-id', 'duplicate-id', 'missing-payment']);
  }
});

test('missing ids on either side are rejected and explained', () => {
  const r = reconcile(
    [{ memo: 'x', amount: '5', asset: 'XLM' },
     { id: '  ', memo: 'y', amount: '5', asset: 'XLM' },
     { id: 'INV-OK', memo: 'z', amount: '5', asset: 'XLM' }],
    [{ memo: 'z', amount: '5', asset: 'XLM' },
     { id: null, memo: 'z', amount: '5', asset: 'XLM' }]);
  assert.equal(r.matched.length, 0);
  assert.deepEqual(r.issues.map(i => i.kind),
    ['missing-id', 'missing-id', 'missing-id', 'missing-id', 'missing-payment']);
});

test('verdict scenario: same memo two payments + one missing (both orders)', () => {
  const invs = [
    { id: 'INV-1', memo: 'same', amount: '10', asset: 'USDC' },
    { id: 'INV-2', memo: 'same', amount: '20', asset: 'USDC' },
    { id: 'INV-3', memo: 'gone', amount: '5', asset: 'USDC' },
  ];
  const pays = [
    { id: 'tx-1', memo: 'same', amount: '10.0000000', asset: 'USDC' },
    { id: 'tx-2', memo: 'same', amount: '20.0000000', asset: 'USDC' },
  ];
  for (const p of [pays, [...pays].reverse()]) {
    const r = reconcile(invs, p);
    assert.deepEqual(
      r.matched.map(m => [m.invoice, m.payment]).sort(),
      [['INV-1', 'tx-1'], ['INV-2', 'tx-2']]);
    assert.deepEqual(r.issues.map(i => [i.invoice, i.kind]),
      [['INV-3', 'missing-payment']]);
    assert.deepEqual(r.summary, { invoices: 3, matched: 2, issues: 1 });
  }
});
