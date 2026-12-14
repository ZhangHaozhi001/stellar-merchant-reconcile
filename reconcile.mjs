// Merchant payment reconciliation for Stellar receipts.
// Matches expected invoices to incoming payments by memo + amount + asset,
// and explains every unmatched item instead of silently dropping it.
// Pure engine, no network: testnet-demo.mjs wires it to Horizon/Friendbot;
// tests use synthetic fixtures and say so.
//
// Amounts are compared as exact 7-decimal fixed-point integers (Stellar
// stroops) via BigInt — never as JS Number, which would merge amounts that
// differ by one stroop at large magnitudes. Amounts must be decimal strings
// (a JS number may already have lost precision before it reaches us).

const STROOPS_PER_UNIT = 10_000_000n; // 10^7

// Returns BigInt stroops, or null for anything not a positive decimal
// string with at most 7 decimal places (empty, signed, exponent, comma,
// zero, or sub-stroop precision are all rejected, not rounded).
export function parseAmount(value) {
  if (typeof value !== 'string') return null;
  const text = value.trim();
  const match = /^(\d+)(?:\.(\d{1,7}))?$/.exec(text);
  if (!match) return null;
  const whole = BigInt(match[1]);
  const fraction = BigInt((match[2] ?? '').padEnd(7, '0') || '0');
  const stroops = whole * STROOPS_PER_UNIT + fraction;
  return stroops > 0n ? stroops : null;
}

// An id is usable only when present and unique on its own side. Missing or
// duplicated ids are rejected before any table is built: keying amounts or
// "used" state by a repeated id would let one record silently overwrite or
// consume another, dropping it from the audit trail entirely.
function idProblems(records) {
  const counts = new Map();
  for (const r of records) {
    if (r.id === null || r.id === undefined || String(r.id).trim() === '') continue;
    const key = String(r.id);
    counts.set(key, (counts.get(key) ?? 0) + 1);
  }
  return records.map(r => {
    if (r.id === null || r.id === undefined || String(r.id).trim() === '') return 'missing-id';
    return counts.get(String(r.id)) > 1 ? 'duplicate-id' : null;
  });
}

export function reconcile(invoices, payments) {
  const matched = [], issues = [], used = new Set(); // used: payment indexes
  const invoiceIdProblem = idProblems(invoices);
  const paymentIdProblem = idProblems(payments);
  const invoiceAmount = invoices.map(inv => parseAmount(inv.amount));
  const paymentAmount = payments.map(p => parseAmount(p.amount));
  const invoiceRejected = invoices.map((inv, i) => {
    if (invoiceIdProblem[i]) {
      issues.push({ invoice: inv.id ?? '', kind: invoiceIdProblem[i],
        detail: invoiceIdProblem[i] === 'missing-id'
          ? 'invoice has no id; rejected before matching'
          : `invoice id ${JSON.stringify(inv.id)} appears more than once; all copies rejected before matching` });
      return true;
    }
    if (invoiceAmount[i] === null) {
      issues.push({ invoice: inv.id, kind: 'invalid-amount',
        detail: `invoice amount ${JSON.stringify(inv.amount)} is not a positive decimal string with at most 7 decimal places` });
      return true;
    }
    return false;
  });
  payments.forEach((p, i) => {
    if (paymentIdProblem[i]) {
      used.add(i); // explained here; never matched, never "unmatched" twice
      issues.push({ payment: p.id ?? '', kind: paymentIdProblem[i],
        detail: paymentIdProblem[i] === 'missing-id'
          ? 'payment has no id; rejected before matching'
          : `payment id ${JSON.stringify(p.id)} appears more than once; all copies rejected before matching` });
    } else if (paymentAmount[i] === null) {
      used.add(i);
      issues.push({ payment: p.id, kind: 'invalid-amount',
        detail: `payment amount ${JSON.stringify(p.amount)} is not a positive decimal string with at most 7 decimal places` });
    }
  });

  // Plain index arrays, not iterator helpers: those need Node 22+, and the
  // README promises Node 20+ for judges cloning this repo.
  const validInvoiceIdx = invoices.map((_, i) => i).filter(i => !invoiceRejected[i]);
  const remaining = new Set(validInvoiceIdx);

  // Phase 1: global exact matching. Every invoice gets its exact payment
  // before any mismatch explanation consumes a payment, so the result does
  // not depend on invoice order when several invoices share one memo.
  for (const i of validInvoiceIdx) {
    const inv = invoices[i];
    const exactIdx = payments.findIndex((p, j) =>
      !used.has(j) &&
      (p.memo ?? '') === (inv.memo ?? '') &&
      p.asset === inv.asset &&
      paymentAmount[j] === invoiceAmount[i]);
    if (exactIdx !== -1) {
      used.add(exactIdx);
      remaining.delete(i);
      matched.push({ invoice: inv.id, payment: payments[exactIdx].id, _i: i });
    }
  }

  // Phase 2: explain the leftovers. A same-memo leftover payment is the
  // mismatch candidate (prefer same asset, then smallest exact difference);
  // no same-memo payment at all means the payment is missing.
  for (const i of validInvoiceIdx) {
    if (!remaining.has(i)) continue;
    const inv = invoices[i];
    const candidates = payments.map((_, j) => j).filter(j =>
      !used.has(j) && (payments[j].memo ?? '') === (inv.memo ?? ''));
    if (candidates.length === 0) {
      issues.push({ invoice: inv.id, kind: 'missing-payment', detail: `no payment with memo ${inv.memo}` });
      continue;
    }
    const diff = j => {
      const d = paymentAmount[j] - invoiceAmount[i];
      return d < 0n ? -d : d;
    };
    candidates.sort((a, b) =>
      Number(payments[b].asset === inv.asset) - Number(payments[a].asset === inv.asset) ||
      (diff(a) < diff(b) ? -1 : diff(a) > diff(b) ? 1 : 0));
    const j = candidates[0];
    const p = payments[j];
    used.add(j);
    issues.push({ invoice: inv.id, payment: p.id, kind: 'amount-or-asset-mismatch',
      detail: `expected ${inv.amount} ${inv.asset}, got ${p.amount} ${p.asset}` });
  }

  payments.forEach((p, j) => {
    if (!used.has(j)) issues.push({ payment: p.id, kind: 'unmatched-payment', detail: `memo ${p.memo ?? '(none)'}` });
  });
  // Keep matched in invoice order for a stable audit trail (by position,
  // never by id — ids are exactly what may be duplicated).
  matched.sort((a, b) => a._i - b._i);
  for (const m of matched) delete m._i;
  return { matched, issues,
    summary: { invoices: invoices.length, matched: matched.length, issues: issues.length } };
}

export function toCsv(result) {
  const rows = [['invoice', 'payment', 'status', 'detail']];
  for (const m of result.matched) rows.push([m.invoice, m.payment, 'matched', '']);
  for (const i of result.issues) rows.push([i.invoice ?? '', i.payment ?? '', i.kind, i.detail]);
  return rows.map(r => r.map(c => `"${String(c).replaceAll('"', '""')}"`).join(',')).join('\n') + '\n';
}
