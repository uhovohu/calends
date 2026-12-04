import assert from 'node:assert/strict';
import { test } from 'node:test';
import { carpoolYear } from './carpool.ts';
import { cashVsAccrual } from './metrics.ts';
import { netAllOutlook, netMonthlyCash, netYearOutlook } from './net-spend.ts';
import { proxyYear } from './proxy.ts';
import { yearOutlook } from './scope-report.ts';
import { DEFAULT_SETTINGS, type AppState, type FxHistory, type FxTable, type Subscription } from './types.ts';

const fx = (rates: Record<string, number>, updatedAt = '2026-06-15'): FxTable => ({
  base: 'USD',
  rates: { USD: 1, CNY: 7.2, EUR: 0.9, ...rates },
  updatedAt,
});

const mkState = (subscriptions: Subscription[], overrides: Partial<AppState> = {}): AppState => ({
  subscriptions,
  methods: [],
  people: [],
  settings: { ...DEFAULT_SETTINGS, baseCurrency: 'CNY', collectCurrency: 'CNY' },
  fx: fx({}),
  ...overrides,
});

const mkSub = (partial: Partial<Subscription> & Pick<Subscription, 'id' | 'name' | 'price' | 'start'>): Subscription => ({
  category: 'Tools',
  tags: [],
  currency: 'CNY',
  cycle: { unit: 'month', every: 1 },
  status: 'active',
  ...partial,
});

test('owner carpool: counts full card outflow minus member receipts at receipt-date FX, excludes opening/zero, preserves seat-share functions', () => {
  const today = '2026-03-15';
  const fxHistory: FxHistory = {
    '2026-01-01': { USD: 1, CNY: 7.0 },
    '2026-01-10': { USD: 1, CNY: 7.1 },
    '2026-02-01': { USD: 1, CNY: 7.2 },
    '2026-02-15': { USD: 1, CNY: 7.5 },
  };
  // Annual owner carpool: $100/yr charged Jan 1 (at 7.0 = ¥700), 2 seats (myShareFactor = 0.5).
  // Member A pays USD 50 on Feb 15 (at 7.5 = ¥375) covering 2026-01-01..2026-12-31.
  // Member B has an opening receipt (amount 0 / opening: true) which must NOT count as received cash.
  const sub = mkSub({
    id: 'car-1',
    name: 'Cloud Family',
    price: 100,
    currency: 'USD',
    cycle: { unit: 'year', every: 1 },
    start: '2026-01-01',
    share: {
      role: 'owner',
      seats: 2,
      members: [
        {
          id: 'm1',
          name: 'Alex',
          share: 50,
          fee: 50,
          feeCurrency: 'USD',
          billEvery: 12,
          joined: '2026-01-01',
          receipts: [
            { id: 'r1', date: '2026-02-15', amount: 50, currency: 'USD', periods: ['2026-01-01'] },
            { id: 'r-zero', date: '2026-02-20', amount: 0, currency: 'USD', periods: [] },
          ],
        },
        {
          id: 'm2',
          name: 'Blake',
          share: 0,
          fee: 0,
          feeCurrency: 'CNY',
          billEvery: 12,
          joined: '2026-01-01',
          exempt: true,
          receipts: [{ id: 'opening', date: '2026-01-01', amount: 0, currency: 'CNY', periods: ['2026-01-01'], opening: true }],
        },
      ],
    },
  });
  const state = mkState([sub], { fxHistory });
  const net = netYearOutlook(state, today, 2026);

  // Outflow = full $100 * 7.0 = 700 (not 350!)
  assert.equal(Math.round(net.outTotal.value), 700);
  // Carpool received = $50 * 7.5 = 375 (receipt-date FX)
  assert.equal(Math.round(net.breakdown.carpool.total.value), 375);
  assert.equal(net.breakdown.proxy.total.value, 0);
  // Net spend = 700 - 375 = 325 (all realized by Mar 15)
  assert.equal(Math.round(net.current.paid), 325);
  assert.equal(Math.round(net.current.pending), 0);
  assert.equal(Math.round(net.current.total), 325);

  // Month breakdown: Jan = +700 (outflow), Feb = -375 (net inflow, negative spend!)
  assert.equal(Math.round(net.months[0].total), 700);
  assert.equal(Math.round(net.months[1].total), -375);

  // Monthly net cash: Jan out=700 / in=0 / net=700; Feb out=0 / in=375 / net=-375 (negative net inflow bar)
  const rows = netMonthlyCash(state, today, 2, 9);
  assert.equal(Math.round(rows[0].out), 700);
  assert.equal(Math.round(rows[0].in), 0);
  assert.equal(Math.round(rows[0].net), 700);
  assert.equal(Math.round(rows[1].out), 0);
  assert.equal(Math.round(rows[1].in), 375);
  assert.equal(Math.round(rows[1].net), -375);
  assert.equal(rows[0].projected, false);
  assert.equal(rows[3].projected, true);

  // Existing seat-share functions stay on my-share basis (50% of 700 = 350)
  assert.equal(Math.round(yearOutlook(state, today, 2026).current.total), 350);
  assert.equal(Math.round(cashVsAccrual(state, today, 2, 9)[0].cash), 350);
  assert.equal(Math.round(carpoolYear(state, today, '2026').net), 375 - 700);
});

test('owner carpool leaveRefund reduces carpool inflow on refund date', () => {
  const today = '2026-06-15';
  const sub = mkSub({
    id: 'car-leave',
    name: 'Video Family',
    price: 240,
    cycle: { unit: 'year', every: 1 },
    start: '2026-01-01',
    share: {
      role: 'owner',
      seats: 2,
      members: [
        {
          id: 'm1',
          name: 'Casey',
          share: 120,
          fee: 120,
          feeCurrency: 'CNY',
          billEvery: 12,
          joined: '2026-01-01',
          left: '2026-04-01',
          receipts: [{ id: 'r1', date: '2026-01-05', amount: 120, currency: 'CNY', periods: ['2026-01-01'] }],
          leaveRefund: { date: '2026-04-01', amount: 90, currency: 'CNY' },
        },
      ],
    },
  });
  const state = mkState([sub]);
  const net = netYearOutlook(state, today, 2026);
  // Outflow 240, carpool net inflow = 120 - 90 = 30 -> net spend = 210
  assert.equal(net.outTotal.value, 240);
  assert.equal(net.breakdown.carpool.total.value, 30);
  assert.equal(net.current.total, 210);
  assert.equal(net.months[3].total, 90); // April refund back to member increases net spend
});

test('member carpool (role=member): counts my recorded price as outflow with no carpool inflow', () => {
  const today = '2026-03-15';
  const sub = mkSub({
    id: 'mem-1',
    name: 'Music Seat',
    price: 15,
    cycle: { unit: 'month', every: 1 },
    start: '2026-01-01',
    share: { role: 'member', seats: 6, members: [], payTo: 'Host' },
  });
  const state = mkState([sub]);
  const net = netYearOutlook(state, today, 2026);
  assert.equal(net.outTotal.value, 180);
  assert.equal(net.inTotal.value, 0);
  assert.equal(net.current.paid, 45); // Jan, Feb, Mar
  assert.equal(net.current.pending, 135); // Apr..Dec
  assert.equal(net.breakdown.carpool.subs.length, 0);
  assert.deepEqual(
    net.breakdown.out.subs.map((s) => s.id),
    ['mem-1'],
  );
});

test('proxy subscription: includes actual proxy.charged outflow and proxy.receipts at receipt-date FX; excludes opening receipts', () => {
  const today = '2026-03-15';
  const fxHistory: FxHistory = {
    '2026-01-01': { USD: 1, CNY: 7.0 },
    '2026-02-01': { USD: 1, CNY: 7.0 },
    '2026-02-05': { USD: 1, CNY: 7.2 },
    '2026-03-01': { USD: 1, CNY: 7.0 },
  };
  // Monthly $10 proxy started Jan 1, stopped after Mar 1 (end 2026-03-31).
  // Jan actual card charge recorded as CNY 74 in proxy.charged; recipient reimbursed CNY 74 on Jan 3.
  // Feb list $10 (70 CNY at Feb 1); recipient paid $10 on Feb 5 (72 CNY at Feb 5).
  // Mar list $10 (70 CNY); settled via opening (ignored as cash inflow).
  const sub = mkSub({
    id: 'px-1',
    name: 'Friend VPS',
    price: 10,
    currency: 'USD',
    cycle: { unit: 'month', every: 1 },
    start: '2026-01-01',
    end: '2026-03-31',
    proxy: {
      for: 'Jordan',
      charged: [{ charge: '2026-01-01', amount: 74, currency: 'CNY' }],
      receipts: [
        { id: 'pr1', date: '2026-01-03', amount: 74, currency: 'CNY', periods: ['2026-01-01'] },
        { id: 'pr2', date: '2026-02-05', amount: 10, currency: 'USD', periods: ['2026-02-01'] },
        { id: 'pr-open', date: '2026-03-01', amount: 0, currency: 'CNY', periods: ['2026-03-01'], opening: true },
      ],
    },
  });
  const state = mkState([sub], { fxHistory });
  const net = netYearOutlook(state, today, 2026);
  // Outflows: 74 (Jan) + 70 (Feb) + 70 (Mar) = 214
  assert.equal(Math.round(net.outTotal.value), 214);
  // Proxy inflows: 74 (Jan) + 72 (Feb) = 146 (Mar opening excluded)
  assert.equal(Math.round(net.breakdown.proxy.total.value), 146);
  assert.equal(Math.round(net.current.total), 214 - 146);
  assert.deepEqual(
    net.breakdown.proxy.subs.map((s) => s.id),
    ['px-1'],
  );

  // Monthly net cash: Jan out=74 / in=74 / net=0, Feb out=70 / in=72 / net=-2, Mar out=70 / in=0 / net=70 (opening excluded)
  const rows = netMonthlyCash(state, today, 2, 0);
  assert.equal(Math.round(rows[0].out), 74);
  assert.equal(Math.round(rows[0].in), 74);
  assert.equal(Math.round(rows[0].net), 0);
  assert.equal(Math.round(rows[1].out), 70);
  assert.equal(Math.round(rows[1].in), 72);
  assert.equal(Math.round(rows[1].net), -2);
  assert.equal(Math.round(rows[2].out), 70);
  assert.equal(Math.round(rows[2].in), 0);
  assert.equal(Math.round(rows[2].net), 70);

  // Existing yearOutlook still excludes proxy, and proxyYear still works
  assert.equal(yearOutlook(state, today, 2026).current.total, 0);
  assert.equal(proxyYear(state, today, '2026').subs.length, 1);
});

test('refunds reduce outflow and failed charges are excluded', () => {
  const today = '2026-03-15';
  const sub = mkSub({
    id: 'ref-1',
    name: 'Cloud App',
    price: 100,
    cycle: { unit: 'month', every: 1 },
    start: '2026-01-01',
    end: '2026-02-28',
    payments: [
      { date: '2026-01-01', amount: 100 },
      { date: '2026-01-20', amount: -40, kind: 'refund' },
      { date: '2026-02-01', amount: 0, kind: 'failed' },
      { date: '2026-02-02', amount: 100 },
    ],
  });
  const failedOnly = mkSub({
    id: 'fail-only',
    name: 'Declined Trial',
    price: 50,
    cycle: { unit: 'month', every: 1 },
    start: '2026-01-01',
    end: '2026-01-31',
    payments: [{ date: '2026-01-01', amount: 0, kind: 'failed' }],
  });
  const state = mkState([sub, failedOnly]);
  const net = netYearOutlook(state, today, 2026);
  // 100 - 40 + 100 = 160; failedOnly excluded from subs
  assert.equal(net.outTotal.value, 160);
  assert.equal(net.current.total, 160);
  assert.deepEqual(
    net.breakdown.out.subs.map((s) => s.id),
    ['ref-1'],
  );
});

test('second-hand transfers: buy adds to outflow and sell reduces outflow by date', () => {
  const today = '2026-06-15';
  const sub = mkSub({
    id: 'tr-1',
    name: 'Lifetime Deal',
    price: 0,
    cycle: { unit: 'lifetime', every: 1 },
    start: '2026-01-01',
    transfers: [
      { kind: 'buy', date: '2026-02-10', amount: 500, currency: 'CNY' },
      { kind: 'sell', date: '2026-05-10', amount: 350, currency: 'CNY' },
    ],
  });
  const state = mkState([sub]);
  const net = netYearOutlook(state, today, 2026);
  assert.equal(net.outTotal.value, 150);
  assert.equal(net.current.paid, 150);
  assert.equal(net.months[1].total, 500); // Feb buy
  assert.equal(net.months[4].total, -350); // May sell
  // Monthly net cash includes transfers in out and net
  const rows = netMonthlyCash(state, today, 5, 0);
  assert.equal(rows[1].out, 500);
  assert.equal(rows[1].in, 0);
  assert.equal(rows[1].net, 500);
  assert.equal(rows[4].out, -350);
  assert.equal(rows[4].in, 0);
  assert.equal(rows[4].net, -350);
});

test('future receivables: unpaid future carpool/proxy periods reduce pending net spend and monthly net cash; prepaid future periods are not double-counted', () => {
  const today = '2026-03-15';
  // Carpool owner: ¥100/mo on the 1st. Member pays ¥40/mo.
  // Member already prepaid April (2026-04-01) on 2026-03-10 -> counted in Mar paid, NOT in Apr future receivable!
  // May (2026-05-01) and Jun (2026-06-01) are unpaid future receivables -> counted in May & Jun pending inflows!
  const car = mkSub({
    id: 'car-fut',
    name: 'Suite Family',
    price: 100,
    cycle: { unit: 'month', every: 1 },
    start: '2026-03-01',
    share: {
      role: 'owner',
      seats: 2,
      members: [
        {
          id: 'm1',
          name: 'Taylor',
          share: 40,
          fee: 40,
          feeCurrency: 'CNY',
          billEvery: 1,
          joined: '2026-03-01',
          receipts: [
            { id: 'r-mar', date: '2026-03-02', amount: 40, currency: 'CNY', periods: ['2026-03-01'] },
            { id: 'r-apr-pre', date: '2026-03-10', amount: 40, currency: 'CNY', periods: ['2026-04-01'] },
          ],
          waivers: [{ id: 'w-jul', date: '2026-03-10', periods: ['2026-07-01'] }],
        },
      ],
    },
  });
  // Proxy: ¥50/mo on the 1st, started Mar 1. Mar paid on Mar 2. Future Apr..Dec unpaid.
  const px = mkSub({
    id: 'px-fut',
    name: 'Friend Storage',
    price: 50,
    cycle: { unit: 'month', every: 1 },
    start: '2026-03-01',
    proxy: {
      for: 'Sam',
      receipts: [{ id: 'pr-mar', date: '2026-03-02', amount: 50, currency: 'CNY', periods: ['2026-03-01'] }],
    },
  });
  const state = mkState([car, px]);
  const net = netYearOutlook(state, today, 2026);

  // March (paid): out = 100 + 50 = 150; in = 40 + 40 (prepaid Apr) + 50 = 130 -> paid net = 20
  assert.equal(net.current.paid, 20);
  // April: out = 100 + 50 = 150; in = 0 (carpool prepaid!) + 50 (proxy receivable) = 50 -> Apr net = 100
  assert.equal(net.months[3].pending, 100);
  // May: out = 150; in = 40 + 50 = 90 -> May net = 60
  assert.equal(net.months[4].pending, 60);
  // July (carpool waived): out = 150; in = 0 + 50 = 50 -> Jul net = 100
  assert.equal(net.months[6].pending, 100);

  // Monthly net cash matches per-month out / in / net (Mar: 150 / 130 / 20; Apr: 150 / 50 / 100; May: 150 / 90 / 60; Jul: 150 / 50 / 100)
  const monthly = netMonthlyCash(state, today, 0, 4);
  assert.deepEqual(
    monthly.map((r) => [r.month, r.out, r.in, r.net, r.projected]),
    [
      ['2026-03', 150, 130, 20, false],
      ['2026-04', 150, 50, 100, true],
      ['2026-05', 150, 90, 60, true],
      ['2026-06', 150, 90, 60, true],
      ['2026-07', 150, 50, 100, true],
    ],
  );
});

test('year switching (past, current, next) and All mode with YoY net comparison', () => {
  const today = '2026-04-15';
  // Monthly ¥100 started 2025-01-01; member pays ¥30/mo throughout 2025, then raises to ¥50/mo in 2026.
  const sub = mkSub({
    id: 'yr-1',
    name: 'Cloud Pro',
    price: 100,
    cycle: { unit: 'month', every: 1 },
    start: '2025-01-01',
    share: {
      role: 'owner',
      seats: 2,
      members: [
        {
          id: 'm1',
          name: 'Morgan',
          share: 50,
          fee: 50,
          feeCurrency: 'CNY',
          billEvery: 1,
          joined: '2025-01-01',
          feeHistory: [
            { from: '2025-01-01', fee: 30, currency: 'CNY', billEvery: 1 },
            { from: '2026-01-01', fee: 50, currency: 'CNY', billEvery: 1 },
          ],
          receipts: [
            // 2025: 12 monthly receipts of 30
            ...Array.from({ length: 12 }, (_, i) => {
              const m = `2025-${String(i + 1).padStart(2, '0')}-01`;
              return { id: `r25-${i}`, date: m, amount: 30, currency: 'CNY', periods: [m] };
            }),
            // 2026 Jan–Apr: 4 monthly receipts of 50
            ...Array.from({ length: 4 }, (_, i) => {
              const m = `2026-${String(i + 1).padStart(2, '0')}-01`;
              return { id: `r26-${i}`, date: m, amount: 50, currency: 'CNY', periods: [m] };
            }),
          ],
        },
      ],
    },
  });
  const state = mkState([sub]);

  // Past year 2025: 1200 out - 360 in = 840 (all paid, 0 pending, no 2024 data -> change undefined)
  const y25 = netYearOutlook(state, today, 2025);
  assert.equal(y25.current.paid, 840);
  assert.equal(y25.current.pending, 0);
  assert.equal(y25.samePeriod.change, undefined);

  // Current year 2026: 1200 out - (4*50 paid + 8*50 future) = 600; paid = 400-200 = 200; pending = 800-400 = 400
  const y26 = netYearOutlook(state, today, 2026);
  assert.equal(y26.current.paid, 200);
  assert.equal(y26.current.pending, 400);
  assert.equal(y26.current.total, 600);
  // Same-period YoY (Jan 1 – Apr 15): 2026 = 200 vs 2025 = 4*(100-30) = 280 -> delta = -80
  assert.equal(y26.samePeriod.amount, 200);
  assert.equal(y26.samePeriod.previous, 280);
  assert.equal(y26.samePeriod.change?.amount, -80);

  // Next year 2027: all pending = 12*(100-50) = 600; compares full 2027 (600) vs full 2026 (600) -> delta = 0
  const y27 = netYearOutlook(state, today, 2027);
  assert.equal(y27.current.paid, 0);
  assert.equal(y27.current.pending, 600);
  assert.equal(y27.samePeriod.change?.amount, 0);

  // All mode (2025-01-01 through 2026-04-15, no future): out = 1600, in = 360 + 200 = 560, net = 1040
  const all = netAllOutlook(state, today);
  assert.equal(all.since, '2025-01-01');
  assert.equal(all.outTotal.value, 1600);
  assert.equal(all.inTotal.value, 560);
  assert.equal(all.total.value, 1040);
  assert.equal(all.years.length, 2);
  assert.equal(all.years[0].total, 840);
  assert.equal(all.years[0].out.value, 1200);
  assert.equal(all.years[0].in.value, 360);
  assert.equal(all.years[1].total, 200);
  assert.equal(all.years[1].out.value, 400);
  assert.equal(all.years[1].in.value, 200);
});

test('missing FX marks totals incomplete with unconverted amounts instead of silently treating as zero', () => {
  const today = '2026-03-15';
  const knownSub = mkSub({
    id: 'cny-1',
    name: 'Local Sub',
    price: 100,
    currency: 'CNY',
    cycle: { unit: 'year', every: 1 },
    start: '2026-01-01',
  });
  const missingOut = mkSub({
    id: 'xyz-out',
    name: 'Mystery Out',
    price: 25,
    currency: 'XYZ',
    cycle: { unit: 'year', every: 1 },
    start: '2026-01-01',
  });
  const missingIn = mkSub({
    id: 'car-missing-in',
    name: 'Mixed Car',
    price: 200,
    currency: 'CNY',
    cycle: { unit: 'year', every: 1 },
    start: '2026-01-01',
    share: {
      role: 'owner',
      seats: 2,
      members: [
        {
          id: 'm1',
          name: 'Riley',
          share: 50,
          fee: 10,
          feeCurrency: 'ZZZ',
          billEvery: 12,
          joined: '2026-01-01',
          receipts: [{ id: 'r1', date: '2026-02-01', amount: 10, currency: 'ZZZ', periods: ['2026-01-01'] }],
        },
      ],
    },
  });
  const missingFutureProxy = mkSub({
    id: 'px-missing-fut',
    name: 'Future Mystery Proxy',
    price: 15,
    currency: 'QQQ',
    cycle: { unit: 'year', every: 1 },
    start: '2026-04-01',
    proxy: { for: 'Quinn' },
  });

  const state = mkState([knownSub, missingOut, missingIn, missingFutureProxy]);
  const net = netYearOutlook(state, today, 2026);

  // Known CNY outflow = 100 + 200 = 300; XYZ 25 and QQQ 15 are unconverted
  assert.equal(net.outTotal.incomplete, true);
  assert.equal(net.outTotal.value, 300);
  assert.equal(net.outTotal.unconverted.XYZ, 25);
  assert.equal(net.outTotal.unconverted.QQQ, 15);

  // Carpool receipt ZZZ 10 is unconverted; proxy future receivable QQQ 15 is unconverted
  assert.equal(net.breakdown.carpool.total.incomplete, true);
  assert.equal(net.breakdown.carpool.total.unconverted.ZZZ, 10);
  assert.equal(net.breakdown.proxy.total.incomplete, true);
  assert.equal(net.breakdown.proxy.total.unconverted.QQQ, 15);

  // Net spend retains incomplete=true, known base value=300, and signed unconverted entries
  assert.equal(net.current.partial.total.incomplete, true);
  assert.equal(net.current.partial.total.value, 300);
  assert.equal(net.current.partial.total.unconverted.XYZ, 25);
  assert.equal(net.current.partial.total.unconverted.ZZZ, -10);

  // Monthly net cash keeps incomplete flag on affected months' out / in / net
  const rows = netMonthlyCash(state, today, 2, 3);
  assert.equal(rows[0].partial.out.incomplete, true); // Jan XYZ 25
  assert.equal(rows[0].partial.net.incomplete, true);
  assert.equal(rows[0].partial.in.incomplete, false);
  assert.equal(rows[1].partial.in.incomplete, true); // Feb ZZZ 10
  assert.equal(rows[1].partial.net.incomplete, true);
  assert.equal(rows[3].partial.out.incomplete, true); // Apr QQQ 15 proxy out
  assert.equal(rows[3].partial.in.incomplete, true); // Apr QQQ 15 proxy in
  assert.equal(rows[3].partial.net.incomplete, true);
});
