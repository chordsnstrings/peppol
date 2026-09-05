/**
 * The receivables subledger over HTTP: raise a real invoice through the
 * document store, post it, receive against it, and check that the ageing, the
 * control account and the trial balance all agree.
 */
const B = process.env.BASE ?? 'http://localhost:3000';
let cookie = '';
let pass = 0, fail = 0;
const ok = (n, x = '') => { pass++; console.log(`  PASS  ${n}${x ? ' — ' + x : ''}`); };
const bad = (n, e) => { fail++; console.log(`  FAIL  ${n} — ${e}`); };
const check = (n, c, x = '') => (c ? ok(n, x) : bad(n, x || 'assertion failed'));

async function call(method, path, body) {
  const r = await fetch(B + path, {
    method,
    headers: { 'content-type': 'application/json', origin: B, ...(cookie ? { cookie } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  });
  const sc = r.headers.getSetCookie?.() ?? [];
  if (sc.length) cookie = sc.map(c => c.split(';')[0]).join('; ');
  let j = null; try { j = await r.json(); } catch {}
  return { status: r.status, body: j };
}

const email = `ar${Date.now()}@test.ae`;
const ENT = 'ent-ar-' + Date.now();
let r = await call('POST', '/api/auth/register', { name: 'AR Tester', email, password: 'test-password-123', orgName: 'AR Test LLC', locale: 'en' });
check('register', r.status === 200, `HTTP ${r.status}`);

r = await call('POST', '/api/ledger/setup', { entityId: ENT, fiscalYear: '2026', startsOn: '2026-01-01' });
check('books opened', r.status === 200, `${r.body?.accounts} accounts`);

const invId = 'inv-' + Date.now();
const invoice = {
  id: invId, entityId: ENT, direction: 'OUTBOUND', docType: 'TAX_INVOICE',
  number: 'INV-2026-001', issueDate: '2026-02-14', supplyDate: '2026-02-14', currency: 'AED',
  buyer: { nameEn: 'Al Marri Trading LLC', trn: '100000000000003' },
  seller: { nameEn: 'AR Test LLC' },
  lines: [
    { id: 'l1', lineNo: 1, description: 'Consulting', qty: 1, unitCode: 'C62', unitPriceMinor: 200000,
      taxProfileCode: 'STANDARD_5', lineNetMinor: 200000, lineVatMinor: 10000 },
    { id: 'l2', lineNo: 2, description: 'Export freight', qty: 1, unitCode: 'C62', unitPriceMinor: 50000,
      taxProfileCode: 'ZERO_EXPORT', lineNetMinor: 50000, lineVatMinor: 0 },
  ],
  totals: { taxExclusiveMinor: 250000, vatMinor: 10000, taxInclusiveMinor: 260000, payableMinor: 260000, perCategory: [] },
  lifecycleStatus: 'DRAFT', exchangeStatus: 'NOT_SENT', reportingStatusC2: 'NOT_REPORTED',
  source: 'EDITOR', compliance: { taxableEventDate: '2026-02-14', daysRemaining: 14, breached: false },
  createdAt: '2026-02-14T00:00:00Z', updatedAt: '2026-02-14T00:00:00Z',
};

r = await call('POST', '/api/store/invoices', invoice);
check('invoice saved to the document store', r.status === 200, `HTTP ${r.status}`);

console.log('\nPOSTING RULES');
r = await call('POST', '/api/ledger/ar/post', { invoiceId: invId });
check('a draft invoice is refused', r.status === 422 && /draft/i.test(r.body?.error ?? ''), r.body?.error?.slice(0, 70));

/*
 * Finalising is a transition the document store no longer accepts.
 *
 * It used to: this harness wrote `lifecycleStatus: 'READY'` straight through
 * `POST /api/store/invoices`, which is exactly the door the credit gate was
 * being fitted to. A gate the client is trusted to consult before doing the
 * thing anyway is a suggestion, so the draft becomes READY on the far side of
 * the check and nowhere else — and this suite has to walk through the door
 * like everybody else, or it would be proving a path no user has.
 */
r = await call('POST', '/api/store/invoices', { ...invoice, lifecycleStatus: 'READY' });
check(
  'the document store keeps the save and declines the transition',
  r.status === 200 && r.body?.item?.lifecycleStatus === 'DRAFT',
  `HTTP ${r.status} ${r.body?.item?.lifecycleStatus}`,
);
check(
  'and says so, rather than answering 200 for something it did not do',
  Array.isArray(r.body?.declined) && /credit-control\/invoice/.test(r.body.declined.join(' ')),
  JSON.stringify(r.body?.declined ?? null).slice(0, 100),
);

r = await call('POST', '/api/ledger/ar/post', { invoiceId: invId });
check('and the invoice is still a draft afterwards', r.status === 422 && /draft/i.test(r.body?.error ?? ''), `HTTP ${r.status}`);

r = await call('POST', '/api/ledger/credit-control/invoice', { invoiceId: invId });
check('invoice finalised through the credit gate', r.status === 200 && r.body?.invoice?.lifecycleStatus === 'READY', `HTTP ${r.status} ${JSON.stringify(r.body).slice(0, 90)}`);
check('and the gate said what it checked', r.body?.gate !== undefined, JSON.stringify(r.body?.gate ?? null).slice(0, 90));

r = await call('POST', '/api/ledger/credit-control/invoice', { invoiceId: invId });
check('finalising twice finds the work done rather than refusing', r.status === 200 && r.body?.alreadyFinalised === true, `HTTP ${r.status}`);

r = await call('POST', '/api/ledger/ar/post', { invoiceId: invId });
check('invoice posts to the ledger', r.status === 200 && r.body?.alreadyPosted === false, r.body?.reference ?? JSON.stringify(r.body).slice(0, 90));
const ref = r.body?.reference;

r = await call('POST', '/api/ledger/ar/post', { invoiceId: invId });
check('posting the same invoice again is a no-op', r.status === 200 && r.body?.alreadyPosted === true && r.body?.reference === ref, r.body?.reference);

console.log('\nWHAT IT DID TO THE BOOKS');
r = await call('GET', `/api/ledger/accounts/1100?entityId=${ENT}`);
const arLine = r.body?.lines?.[0];
check('the receivable is debited with the gross', arLine?.debitMinor === '260000', `dr ${arLine?.debitMinor}`);
check('a control account was reached by its subledger', r.body?.lines?.length === 1, `${r.body?.lines?.length} movements`);

r = await call('GET', `/api/ledger/accounts/4200?entityId=${ENT}`);
check('zero-rated exports land in their own revenue account', r.body?.lines?.[0]?.creditMinor === '50000', `cr ${r.body?.lines?.[0]?.creditMinor}`);

r = await call('GET', `/api/ledger/accounts/2100?entityId=${ENT}`);
check('output VAT is separated from revenue', r.body?.lines?.[0]?.creditMinor === '10000', `cr ${r.body?.lines?.[0]?.creditMinor}`);

r = await call('GET', `/api/ledger/trial-balance?entityId=${ENT}&period=2026-02`);
check('the trial balance ties after posting an invoice', r.body?.balanced === true, `dr ${r.body?.totalDebitMinor} cr ${r.body?.totalCreditMinor}`);

console.log('\nRECEIPTS AND AGEING');
r = await call('GET', `/api/ledger/ar/ageing?entityId=${ENT}&asOf=2026-03-01`);
check('the invoice shows as outstanding', r.body?.totalMinor === '260000', `total ${r.body?.totalMinor}`);
check('and ages from its own date', r.body?.open?.[0]?.daysOld === 15, `${r.body?.open?.[0]?.daysOld} days`);

r = await call('POST', '/api/ledger/ar/post', { invoiceId: invId, kind: 'receipt', paymentId: 'pay-1', receivedOn: '2026-02-25', bankAmountMinor: 100000 });
check('a part payment posts', r.status === 200, r.body?.reference ?? JSON.stringify(r.body).slice(0, 80));

r = await call('GET', `/api/ledger/ar/ageing?entityId=${ENT}&asOf=2026-03-01`);
check('only the unpaid balance stays open', r.body?.totalMinor === '160000', `total ${r.body?.totalMinor}`);
check('the item still ages from the invoice, not the receipt', r.body?.open?.[0]?.daysOld === 15, `${r.body?.open?.[0]?.daysOld} days`);

r = await call('POST', '/api/ledger/ar/post', { invoiceId: invId, kind: 'receipt', paymentId: 'pay-2', receivedOn: '2026-02-27', bankAmountMinor: 160000 });
check('the balancing payment posts', r.status === 200, r.body?.reference);

r = await call('GET', `/api/ledger/ar/ageing?entityId=${ENT}&asOf=2026-03-01`);
check('a settled invoice leaves the ageing report', r.body?.totalMinor === '0' && r.body?.open?.length === 0, `total ${r.body?.totalMinor}, ${r.body?.open?.length} open`);

r = await call('GET', `/api/ledger/trial-balance?entityId=${ENT}&period=2026-02`);
const tbAr = r.body?.rows?.find(x => x.code === '1100');
check('the receivable control account nets to zero', tbAr === undefined || tbAr.balanceMinor === '0', `balance ${tbAr?.balanceMinor ?? 'absent'}`);
check('and the trial balance still ties', r.body?.balanced === true, `diff ${r.body?.differenceMinor}`);

console.log('\nPAYABLES — THE BUYER SIDE');
const billId = 'bill-' + Date.now();
const bill = {
  id: billId, entityId: ENT, direction: 'INBOUND', docType: 'TAX_INVOICE',
  number: 'SUP-9001', issueDate: '2026-02-10', supplyDate: '2026-02-10', currency: 'AED',
  buyer: { nameEn: 'AR Test LLC' }, seller: { nameEn: 'Gulf Supplies LLC', trn: '100000000000011' },
  lines: [
    { id: 'b1', lineNo: 1, description: 'Office rent', qty: 1, unitCode: 'C62', unitPriceMinor: 300000,
      taxProfileCode: 'STANDARD_5', lineNetMinor: 300000, lineVatMinor: 15000 },
    { id: 'b2', lineNo: 2, description: 'Overseas consultancy', qty: 1, unitCode: 'C62', unitPriceMinor: 100000,
      taxProfileCode: 'REVERSE_CHARGE', lineNetMinor: 100000, lineVatMinor: 0 },
  ],
  totals: { taxExclusiveMinor: 400000, vatMinor: 15000, taxInclusiveMinor: 415000, payableMinor: 415000, perCategory: [] },
  lifecycleStatus: 'SENT', exchangeStatus: 'NOT_SENT', reportingStatusC2: 'NOT_REPORTED',
  source: 'INGEST', compliance: { taxableEventDate: '2026-02-10', daysRemaining: 14, breached: false },
  createdAt: '2026-02-10T00:00:00Z', updatedAt: '2026-02-10T00:00:00Z',
};
r = await call('POST', '/api/store/invoices', bill);
check('supplier bill saved', r.status === 200, `HTTP ${r.status}`);

r = await call('POST', '/api/ledger/ap/post', { billId, coding: { b1: '6100' } });
check('bill posts to the ledger', r.status === 200 && r.body?.alreadyPosted === false, r.body?.reference ?? JSON.stringify(r.body).slice(0, 90));
check('reverse charge is self-accounted at 5%', r.body?.reverseChargeMinor === '5000', `${r.body?.reverseChargeMinor} fils`);

r = await call('POST', '/api/ledger/ap/post', { billId });
check('posting the same bill again is a no-op', r.body?.alreadyPosted === true, r.body?.reference);

r = await call('GET', `/api/ledger/accounts/6100?entityId=${ENT}`);
check('the coded line lands in rent, not in a suspense account', r.body?.lines?.[0]?.debitMinor === '300000', `dr ${r.body?.lines?.[0]?.debitMinor}`);

r = await call('GET', `/api/ledger/accounts/2100?entityId=${ENT}`);
const outputVat = (r.body?.lines ?? []).reduce((a, l) => a + BigInt(l.creditMinor) - BigInt(l.debitMinor), 0n);
check('self-accounted VAT reaches the output box', outputVat === 15000n, `output VAT ${outputVat} (10,000 on sales + 5,000 reverse charge)`);

r = await call('GET', `/api/ledger/accounts/1350?entityId=${ENT}`);
const inputVat = (r.body?.lines ?? []).reduce((a, l) => a + BigInt(l.debitMinor) - BigInt(l.creditMinor), 0n);
check('and the same amount is reclaimable as input VAT', inputVat === 20000n, `input VAT ${inputVat} (15,000 charged + 5,000 reclaimed)`);

r = await call('GET', `/api/ledger/ap/ageing?entityId=${ENT}&asOf=2026-03-01`);
check('the bill shows as owed, reported positive', r.body?.totalMinor === '415000', `total ${r.body?.totalMinor}`);

r = await call('POST', '/api/ledger/ap/post', { billId, kind: 'payment', paymentId: 'sp-1', paidOn: '2026-02-28', bankAmountMinor: 415000 });
check('the supplier payment posts', r.status === 200, r.body?.reference ?? JSON.stringify(r.body).slice(0,80));

r = await call('GET', `/api/ledger/ap/ageing?entityId=${ENT}&asOf=2026-03-01`);
check('a paid bill leaves the payables report', r.body?.totalMinor === '0' && r.body?.open?.length === 0, `total ${r.body?.totalMinor}`);

r = await call('GET', `/api/ledger/trial-balance?entityId=${ENT}&period=2026-02`);
check('the trial balance ties across both subledgers', r.body?.balanced === true, `diff ${r.body?.differenceMinor}`);

console.log('\nVAT 201 RETURN');
r = await call('GET', `/api/ledger/vat?entityId=${ENT}&from=2026-02-01&to=2026-02-28`);
const b = (side, n) => (r.body?.[side] ?? []).find(x => x.box === n);
// Box 1 is seven rows, one per emirate, because the VAT 201 distributes the tax
// on standard-rated supplies between them and the split decides where the money
// ends up. This invoice names no emirate on the seller's address, so it lands in
// 1x — which is not a box on the FTA's form and is deliberately not spread
// across the seven in proportion to anything: that would be arithmetic presented
// as a decision, and it would move real money between real emirates.
check('standard-rated sales reach box 1, and say which emirate is missing',
  b('sales','1x')?.amountMinor === '200000' && b('sales','1x')?.vatMinor === '10000',
  `${b('sales','1x')?.amountMinor} @ ${b('sales','1x')?.vatMinor}`);
check('the seven real rows are all present and all nil',
  ['1a','1b','1c','1d','1e','1f','1g'].every((n) => b('sales',n)?.amountMinor === '0'),
  ['1a','1b','1c','1d','1e','1f','1g'].map((n) => `${n}:${b('sales',n)?.amountMinor}`).join(' '));
check('zero-rated exports reach box 4 with no VAT figure', b('sales','4')?.amountMinor === '50000' && b('sales','4')?.vatMinor === null,
  `${b('sales','4')?.amountMinor} / vat ${JSON.stringify(b('sales','4')?.vatMinor)}`);
check('the reverse-charge supply reaches box 3', b('sales','3')?.vatMinor === '5000', `${b('sales','3')?.vatMinor}`);
check('standard-rated expenses reach box 9', b('expenses','9')?.amountMinor === '300000' && b('expenses','9')?.vatMinor === '15000',
  `${b('expenses','9')?.amountMinor} @ ${b('expenses','9')?.vatMinor}`);
check('and the same reverse charge is recoverable in box 10', b('expenses','10')?.vatMinor === '5000', `${b('expenses','10')?.vatMinor}`);
check('the net position is right', r.body?.totalOutputVatMinor === '15000' && r.body?.totalInputVatMinor === '20000' && r.body?.netVatMinor === '-5000',
  `out ${r.body?.totalOutputVatMinor} in ${r.body?.totalInputVatMinor} net ${r.body?.netVatMinor}`);
check('a net reclaim is reported as a reclaim, not a payment', r.body?.payable === false, `payable ${r.body?.payable}`);
check('the return reconciles to both VAT control accounts',
  r.body?.reconciliation?.outputMatches === true && r.body?.reconciliation?.inputMatches === true,
  `2100 ${r.body?.reconciliation?.outputVatPerLedgerMinor} / 1350 ${r.body?.reconciliation?.inputVatPerLedgerMinor}`);
// An entity whose address names no emirate cannot file box 1, and the return
// says exactly that rather than reporting a figure it cannot stand behind. That
// is the one warning this correctly-coded return carries, and it names the fix.
const w = r.body?.warnings ?? [];
check('the only warning is the one it cannot answer for the user',
  w.length === 1 && /carry no emirate/.test(w[0]) && /selling establishment/.test(w[0]),
  JSON.stringify(w).slice(0, 160));

r = await call('GET', `/api/ledger/vat?entityId=${ENT}&from=2026-02-28&to=2026-02-01`);
check('a backwards period is refused', r.status === 422, `HTTP ${r.status}`);

console.log('\nFINANCIAL STATEMENTS');
r = await call('GET', `/api/ledger/statements?entityId=${ENT}&from=2026-01-01&to=2026-02-28`);
const P = r.body?.profitAndLoss, BS = r.body?.balanceSheet;
check('revenue is presented positive, not as the credit the ledger holds',
  P?.revenue?.totalMinor === '250000' && P.revenue.lines.some(l => l.balanceMinor.startsWith('-')),
  `total ${P?.revenue?.totalMinor}`);
check('operating expenses are separated from cost of sales', P?.expenses?.totalMinor === '400000', `opex ${P?.expenses?.totalMinor}`);
check('net profit is revenue less costs', P?.netProfitMinor === '-150000', `net ${P?.netProfitMinor}`);
check('the balance sheet balances', BS?.balanced === true, `difference ${BS?.differenceMinor}`);
check('this year\'s result is carried into equity as a visible line',
  BS?.currentYearEarningsMinor === P?.netProfitMinor && BS.equity.lines.some(l => l.code === '3950'),
  `current year ${BS?.currentYearEarningsMinor}`);
check('assets equal liabilities plus equity', BS?.totalAssetsMinor === BS?.totalLiabilitiesAndEquityMinor,
  `${BS?.totalAssetsMinor} vs ${BS?.totalLiabilitiesAndEquityMinor}`);

r = await call('GET', `/api/ledger/statements?entityId=${ENT}&from=2026-02-28&to=2026-01-01`);
check('a backwards statement period is refused', r.status === 422, `HTTP ${r.status}`);

console.log('\nBANK RECONCILIATION');
// Two receipts posted, one still in transit, plus a charge nobody booked.
r = await call('POST', '/api/ledger/journals', { entityId: ENT, entryDate: '2026-02-05', memo: 'Cleared receipt',
  lines: [{ account: '1010', debit: 500000 }, { account: '4900', credit: 500000 }] });
const clearedRef = r.body?.entry?.id;
check('a receipt is posted', r.status === 200, r.body?.entry?.series + '-' + r.body?.entry?.number);
r = await call('POST', '/api/ledger/journals', { entityId: ENT, entryDate: '2026-02-26', memo: 'Cheque in transit',
  lines: [{ account: '1010', debit: 120000 }, { account: '4900', credit: 120000 }] });
check('and a cheque that has not cleared', r.status === 200);

r = await call('POST', '/api/ledger/bank', { entityId: ENT, account: '1010', action: 'import', lines: [
  { postedOn: '2026-02-05', description: 'Cleared receipt', amountMinor: 500000, balanceMinor: 500000 },
  { postedOn: '2026-02-18', description: 'Monthly account fee', amountMinor: -7500, balanceMinor: 492500 },
]});
check('the statement imports', r.status === 200 && r.body?.imported === 2, `imported ${r.body?.imported}`);

r = await call('POST', '/api/ledger/bank', { entityId: ENT, account: '1010', action: 'import', lines: [
  { postedOn: '2026-02-05', description: 'Cleared receipt', amountMinor: 500000, balanceMinor: 500000 },
  { postedOn: '2026-02-18', description: 'Monthly account fee', amountMinor: -7500, balanceMinor: 492500 },
]});
check('re-importing the same period adds nothing', r.body?.imported === 0 && r.body?.duplicates === 2, `imported ${r.body?.imported}, dup ${r.body?.duplicates}`);

r = await call('GET', `/api/ledger/bank?entityId=${ENT}&account=1010&asOf=2026-02-28`);
const sug = (r.body?.suggestions ?? []).find(s => s.amountMinor === '500000');
check('the cleared receipt is suggested with a reason', sug && sug.confidence >= 80 && sug.why.length > 0,
  sug ? `${sug.confidence}% — ${sug.why.join('; ')}` : 'no suggestion');

r = await call('POST', '/api/ledger/bank', { entityId: ENT, action: 'match', bankLineId: sug.bankLineId, journalLineId: sug.journalLineId });
check('the match is recorded', r.status === 200 && r.body?.matched === true, `HTTP ${r.status}`);

r = await call('GET', `/api/ledger/bank?entityId=${ENT}&account=1010&asOf=2026-02-28`);
let stmt = r.body?.statement;
const fee = stmt?.unmatchedBank?.find(b => b.description === 'Monthly account fee');
check('the unbooked fee is still open and named', fee?.amountMinor === '-7500', JSON.stringify(fee ?? null).slice(0, 80));
check('the cheque in transit is listed on our side', (stmt?.unmatchedLedger ?? []).some(l => l.memo === 'Cheque in transit'),
  `${stmt?.unmatchedLedger?.length} open on our side`);

r = await call('POST', '/api/ledger/bank', { entityId: ENT, action: 'post', bankLineId: fee.id, contraAccount: '6350' });
check('the fee is booked from the bank line', r.status === 200 && /^BK-/.test(r.body?.reference ?? ''), r.body?.reference);

r = await call('GET', `/api/ledger/bank?entityId=${ENT}&account=1010&asOf=2026-02-28`);
stmt = r.body?.statement;
check('the reconciliation now ties to the bank', stmt?.reconciled === true, `difference ${stmt?.differenceMinor}`);
// The account also carries the AR and AP settlements posted earlier in this
// script, so `outstanding` is not just the cheque. What must hold is the
// identity the whole statement rests on.
const identity = BigInt(stmt.ledgerBalanceMinor) - BigInt(stmt.outstandingInLedgerMinor) + BigInt(stmt.unrecordedInBankMinor);
check('the reconciliation identity holds', identity.toString() === stmt.reconciledBalanceMinor && identity.toString() === stmt.statementBalanceMinor,
  `ledger ${stmt.ledgerBalanceMinor} − outstanding ${stmt.outstandingInLedgerMinor} + unrecorded ${stmt.unrecordedInBankMinor} = ${identity} vs bank ${stmt.statementBalanceMinor}`);
check('and the cheque in transit is among what explains the gap',
  (stmt.unmatchedLedger ?? []).some(l => l.memo === 'Cheque in transit' && l.amountMinor === '120000'),
  `${stmt.unmatchedLedger?.length} items explain it`);

r = await call('POST', '/api/ledger/bank', { entityId: ENT, action: 'post', bankLineId: fee.id, contraAccount: '6350' });
check('the same bank line cannot be booked twice', r.status === 422, `HTTP ${r.status} ${String(r.body?.error).slice(0,50)}`);

console.log('\nFIXED ASSETS');
// Put the asset on the balance sheet first — the register records estimates
// about a purchase, it does not replace the purchase.
r = await call('POST', '/api/ledger/journals', { entityId: ENT, entryDate: '2026-02-01', memo: 'Van purchased',
  lines: [{ account: '1500', debit: 12000000 }, { account: '1010', credit: 12000000 }] });
check('the asset purchase posts', r.status === 200, r.body?.entry?.series + '-' + r.body?.entry?.number);

r = await call('POST', '/api/ledger/assets', { entityId: ENT, action: 'add', asset: {
  code: 'FA-001', name: 'Delivery van', acquiredOn: '2026-02-01', costMinor: 12000000, usefulLifeMonths: 60 } });
check('the asset is registered', r.status === 200, r.body?.asset?.code);

r = await call('POST', '/api/ledger/assets', { entityId: ENT, action: 'add', asset: {
  code: 'FA-BAD', name: 'Impossible', acquiredOn: '2026-02-01', costMinor: 1000, residualMinor: 9999, usefulLifeMonths: 12 } });
check('a residual above cost is refused', r.status === 422 && /more than the asset cost/i.test(r.body?.error ?? ''), String(r.body?.error).slice(0, 60));

r = await call('POST', '/api/ledger/assets', { entityId: ENT, action: 'depreciate', period: '2026-02' });
check('a month of depreciation posts', r.status === 200 && r.body?.totalChargeMinor === '200000', `${r.body?.reference} charge ${r.body?.totalChargeMinor}`);

r = await call('POST', '/api/ledger/assets', { entityId: ENT, action: 'depreciate', period: '2026-02' });
check('the same month cannot be charged twice', r.body?.assetsDepreciated === 0 && /already depreciated/.test(r.body?.skipped?.[0]?.reason ?? ''),
  r.body?.skipped?.[0]?.reason);

r = await call('GET', `/api/ledger/assets?entityId=${ENT}`);
const van = (r.body?.assets ?? []).find(a => a.code === 'FA-001');
check('the register shows the net book value', van?.netBookValueMinor === '11800000', `NBV ${van?.netBookValueMinor}`);
check('and the register ties to the ledger', r.body?.ledger?.costAgrees === true && r.body?.ledger?.accumulatedAgrees === true,
  `cost ${r.body?.ledger?.costMinor} accum ${r.body?.ledger?.accumulatedMinor}`);

r = await call('POST', '/api/ledger/assets', { entityId: ENT, action: 'dispose', assetCode: 'FA-001', disposedOn: '2026-02-25', proceedsMinor: 10000000 });
check('disposal books the loss against net book value', r.status === 200 && r.body?.resultMinor === '-1800000' && r.body?.gain === false,
  `NBV ${r.body?.netBookValueMinor}, result ${r.body?.resultMinor}`);

r = await call('POST', '/api/ledger/assets', { entityId: ENT, action: 'dispose', assetCode: 'FA-001', disposedOn: '2026-02-26', proceedsMinor: 1 });
check('an asset cannot be disposed of twice', r.status === 422, `HTTP ${r.status}`);

r = await call('GET', `/api/ledger/trial-balance?entityId=${ENT}&period=2026-02`);
check('the trial balance ties through purchase, depreciation and disposal', r.body?.balanced === true, `diff ${r.body?.differenceMinor}`);

console.log('\nINVENTORY');
r = await call('POST', '/api/ledger/inventory', { entityId: ENT, action: 'add', sku: 'WIDGET', name: 'Widget', uom: 'EA' });
check('an item is added', r.status === 200, r.body?.item?.sku);

r = await call('POST', '/api/ledger/inventory', { entityId: ENT, action: 'receive', sku: 'WIDGET', movedOn: '2026-02-03', quantityMilli: '100000', valueMinor: '500000' });
check('stock is received at cost', r.status === 200 && r.body?.unitCostMinor === '5000', `unit cost ${r.body?.unitCostMinor}`);

r = await call('POST', '/api/ledger/inventory', { entityId: ENT, action: 'receive', sku: 'WIDGET', movedOn: '2026-02-05', quantityMilli: '100000', valueMinor: '700000' });
check('a second receipt averages the cost', r.body?.unitCostMinor === '6000', `unit cost ${r.body?.unitCostMinor} (50 and 70 averaged)`);

r = await call('POST', '/api/ledger/inventory', { entityId: ENT, action: 'issue', sku: 'WIDGET', movedOn: '2026-02-08', quantityMilli: '50000' });
check('an issue costs the weighted average', r.body?.valueMinor === '-300000', `cost of sales ${r.body?.valueMinor}`);
check('and the average is unchanged by issuing', r.body?.unitCostMinor === '6000', `unit cost ${r.body?.unitCostMinor}`);

r = await call('POST', '/api/ledger/inventory', { entityId: ENT, action: 'issue', sku: 'WIDGET', movedOn: '2026-02-09', quantityMilli: '999000' });
check('issuing more than is held is refused, and says why', r.status === 422 && /receipt is probably missing/i.test(r.body?.error ?? ''),
  String(r.body?.error).slice(0, 70));

r = await call('POST', '/api/ledger/inventory', { entityId: ENT, action: 'count', sku: 'WIDGET', movedOn: '2026-02-10', countedMilli: '148000', memo: 'Quarterly count' });
check('a stock count books the shrinkage to its own account', r.status === 200 && r.body?.valueMinor === '-12000',
  `variance ${r.body?.valueMinor}`);

r = await call('GET', `/api/ledger/inventory?entityId=${ENT}`);
check('the valuation ties to account 1200', r.body?.ledger?.agrees === true,
  `list ${r.body?.totals?.valueMinor} vs ledger ${r.body?.ledger?.valueMinor}`);

r = await call('GET', `/api/ledger/inventory?entityId=${ENT}&sku=WIDGET`);
check('the movement history explains the valuation', (r.body?.movements ?? []).length === 4,
  `${r.body?.movements?.length} movements`);

r = await call('GET', `/api/ledger/trial-balance?entityId=${ENT}&period=2026-02`);
check('the trial balance ties through every stock movement', r.body?.balanced === true, `diff ${r.body?.differenceMinor}`);

console.log('\nYEAR END');
r = await call('GET', `/api/ledger/close?entityId=${ENT}&fiscalYear=2026`);
check('the close is blocked while the year is still trading', (r.body?.blockers ?? []).length > 0,
  String(r.body?.blockers?.[0]).slice(0, 70));
const profitBefore = r.body?.netProfitMinor;
check('and it says what the result would be', typeof profitBefore === 'string', `net ${profitBefore}`);

// Hard-close every trading month, which is what a real year end requires.
r = await call('GET', `/api/ledger/periods?entityId=${ENT}`);
const months = (r.body?.periods ?? []).filter(p => !p.isAdjustment && p.label.startsWith('2026'));
for (const m of months) {
  if (m.status === 'open') await call('PATCH', '/api/ledger/periods', { periodId: m.id, status: 'soft_closed' });
  await call('PATCH', '/api/ledger/periods', { periodId: m.id, status: 'hard_closed' });
}
r = await call('GET', `/api/ledger/close?entityId=${ENT}&fiscalYear=2026`);
check('once the months are closed, nothing blocks it', (r.body?.blockers ?? []).length === 0, JSON.stringify(r.body?.blockers ?? []));
check('and the adjustment period is not treated as a blocker',
  !JSON.stringify(r.body?.blockers ?? []).includes('ADJ'), 'adjustment period excluded');

r = await call('POST', '/api/ledger/close', { entityId: ENT, fiscalYear: '2026', action: 'close' });
check('the year closes', r.status === 200 && /^CL-/.test(r.body?.reference ?? ''), `${r.body?.reference}, ${r.body?.accountsClosed} accounts`);
const closedProfit = r.body?.netProfitMinor;

r = await call('GET', `/api/ledger/statements?entityId=${ENT}&from=2026-01-01&to=2026-12-31`);
// Closing a year is a transfer into equity, not trading, so it is taken back
// out of the profit and loss. It used to be left in, which read as nil for
// every closed year — and a corporate tax computation run afterwards then
// found no profit and charged no tax.
check('the profit and loss still reports the year it closed',
  r.body?.profitAndLoss?.netProfitMinor === closedProfit,
  `net ${r.body?.profitAndLoss?.netProfitMinor}, result was ${closedProfit}`);
check('the result now sits in posted retained earnings',
  r.body?.balanceSheet?.equity?.lines?.find(l => l.code === '3900')?.presentedMinor === closedProfit,
  `3900 holds ${r.body?.balanceSheet?.equity?.lines?.find(l => l.code === '3900')?.presentedMinor}, result was ${closedProfit}`);
check('and the balance sheet still balances', r.body?.balanceSheet?.balanced === true, `diff ${r.body?.balanceSheet?.differenceMinor}`);

r = await call('POST', '/api/ledger/close', { entityId: ENT, fiscalYear: '2026', action: 'close' });
check('closing twice does nothing the second time', r.body?.alreadyClosed === true, `${r.body?.reference}`);

r = await call('POST', '/api/ledger/close', { entityId: ENT, fiscalYear: '2026', action: 'open-next' });
check('the next year opens with its periods', r.status === 200 && r.body?.label === '2027' && r.body?.periods === 13,
  `${r.body?.label}, ${r.body?.periods} periods`);

r = await call('POST', '/api/ledger/close', { entityId: ENT, fiscalYear: '2026', action: 'open-next' });
check('opening it twice does not create it twice', r.body?.created === false, `created ${r.body?.created}`);

r = await call('GET', `/api/ledger/statements?entityId=${ENT}&from=2027-01-01&to=2027-12-31`);
check('the new year starts clean and the balance sheet carries itself',
  r.body?.profitAndLoss?.netProfitMinor === '0' && r.body?.balanceSheet?.balanced === true,
  `net ${r.body?.profitAndLoss?.netProfitMinor}, balanced ${r.body?.balanceSheet?.balanced}`);

console.log('\nCROSS-TENANT');
const other = `other${Date.now()}@test.ae`;
const keep = cookie; cookie = '';
r = await call('POST', '/api/auth/register', { name: 'Other', email: other, password: 'test-password-123', orgName: 'Other LLC', locale: 'en' });
r = await call('POST', '/api/ledger/ar/post', { invoiceId: invId });
check("another tenant cannot post someone else's invoice", r.status === 404, `HTTP ${r.status}`);
r = await call('POST', '/api/ledger/ap/post', { billId });
check("another tenant cannot post someone else's bill", r.status === 404, `HTTP ${r.status}`);
r = await call('GET', `/api/ledger/ap/ageing?entityId=${ENT}`);
check("another tenant sees nothing in this entity's payables", r.status !== 200 || r.body?.totalMinor === '0', `HTTP ${r.status} total ${r.body?.totalMinor}`);
cookie = keep;

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
