import {
  addDays,
  addMonths,
  cashChargesBetween,
  chargesBetween,
  chargeServicePeriod,
  collectCurrencyOf,
  currentPhase,
  cycleDays,
  diffDays,
  isSeparate,
  memberLedger,
  nthCharge,
  phaseSubs,
  type Charge,
} from './billing.ts';
import { resolveState } from './bundle.ts';
import { memberCashFlows } from './carpool.ts';
import { amountTotal, chargeTotal, convertedTotal, emptyTotal, scaleTotal, sumTotals, type FxTotal } from './fx-total.ts';
import { monthEnd, type CashAccrual } from './metrics.ts';
import { proxyLedger, withProxyCharged } from './proxy.ts';
import { isSettled } from './receivables.ts';
import type { CashSpan, Comparison, MonthCash } from './scope-report.ts';
import { transferRows, transferSign } from './transfers.ts';
import type { AppState, Subscription } from './types.ts';

export interface NetBreakdownBucket {
  total: FxTotal;
  subs: Subscription[];
}

export interface NetBreakdown {
  out: NetBreakdownBucket;
  carpool: NetBreakdownBucket;
  proxy: NetBreakdownBucket;
  net: NetBreakdownBucket;
}

export interface NetYearOutlook {
  year: string;
  current: CashSpan;
  breakdown: NetBreakdown;
  outTotal: FxTotal;
  inTotal: FxTotal;
  months: MonthCash[];
  samePeriod: {
    through: string;
    previousThrough: string;
    amount: number;
    previous: number;
    change?: Comparison;
    partial: { amount: FxTotal; previous: FxTotal };
  };
}

export interface NetAllOutlook {
  since: string;
  total: FxTotal;
  outTotal: FxTotal;
  inTotal: FxTotal;
  breakdown: NetBreakdown;
  months: MonthCash[];
  years: Array<CashSpan & { year: string }>;
}

export type NetCashAccrual = CashAccrual;

export interface NetNext90 {
  out: FxTotal;
  in: FxTotal;
  net: FxTotal;
}

interface NetFlowRow {
  sub: Subscription;
  date: string;
  /** Outflow = card charge / transfer; carpool = member receipt or receivable; proxy = proxy receipt or receivable. */
  kind: 'out' | 'carpool' | 'proxy';
  /** Signed contribution to net spend (positive = outflow, negative = inflow). Finite known portion; FX status in `partial`. */
  netAmount: number;
  /** Net spend FxTotal (outflow positive, inflow negative). */
  netPartial: FxTotal;
  /** Unsigned magnitude for its own bucket (outflow positive; inflow positive; leave refund negative). */
  bucketPartial: FxTotal;
  owed?: boolean;
  prepaid?: boolean;
  projected?: boolean;
}

const compare = (amount: number, previous: number): Comparison => ({
  amount: amount - previous,
  percent: previous > 0 ? (amount - previous) / previous : undefined,
});

function rowNetTotal(rows: readonly NetFlowRow[]): FxTotal {
  return sumTotals(rows.map((r) => r.netPartial));
}

function isDone(r: Pick<NetFlowRow, 'date' | 'owed' | 'prepaid' | 'projected'>, today: string): boolean {
  if (r.owed || r.projected) return false;
  return r.date <= today || !!r.prepaid;
}

function netSpan(rows: readonly NetFlowRow[], today: string): CashSpan {
  const paid = rows.filter((r) => isDone(r, today));
  const pending = rows.filter((r) => !isDone(r, today));
  const totalPartial = rowNetTotal(rows);
  const paidPartial = rowNetTotal(paid);
  const pendingPartial = rowNetTotal(pending);
  return {
    total: totalPartial.value,
    paid: paidPartial.value,
    pending: pendingPartial.value,
    partial: { total: totalPartial, paid: paidPartial, pending: pendingPartial },
  };
}

function netMonth(rows: readonly NetFlowRow[], month: string, today: string): MonthCash {
  return { month, ...netSpan(rows, today) };
}

function subCharges(s: Subscription, from: string, to: string, today: string): Charge[] {
  const list = chargesBetween(s, from, to, today).filter((c) => c.kind !== 'failed');
  return s.proxy ? withProxyCharged(s, list) : list;
}

function subCashCharges(s: Subscription, from: string, to: string, today: string): Charge[] {
  const list = (phaseSubs(s).some(isSeparate) ? chargesBetween(s, from, to, today) : cashChargesBetween(s, from, to, today)).filter((c) => c.kind !== 'failed');
  return s.proxy ? withProxyCharged(s, list) : list;
}

/** Collect all net-cash rows in [from, to]: full-amount card outflows (all subs + transfers) minus carpool & proxy inflows. */
function collectRows(full: AppState, from: string, to: string, today: string, withOwed = true): NetFlowRow[] {
  const rows: NetFlowRow[] = [];
  const collectCcy = collectCurrencyOf(full.settings);

  // 1. Outflows: every subscription's full charge (no myShareFactor), including owner-carpool, member-carpool and proxy.
  for (const sub of full.subscriptions) {
    for (const c of subCharges(sub, from, to, today)) {
      if (!withOwed && c.unpaid && c.date <= today) continue;
      const part = chargeTotal(full, c);
      if (!part.known && !part.incomplete) continue;
      rows.push({
        sub,
        date: c.date,
        kind: 'out',
        netAmount: part.value,
        netPartial: part,
        bucketPartial: part,
        ...(c.unpaid && c.date <= today ? { owed: true } : {}),
        ...(c.paidOn && c.date > today ? { prepaid: true } : {}),
        ...(c.date > today && !c.paidOn ? { projected: true } : {}),
      });
    }
  }

  // 2. Second-hand transfers (buy adds to outflow, sell reduces outflow; dated through today).
  for (const r of transferRows(full, from, to, today)) {
    const part = amountTotal(r.transfer.amount * transferSign(r.transfer), r.transfer.currency, r.amount);
    if (!part.known && !part.incomplete) continue;
    rows.push({
      sub: r.sub,
      date: r.date,
      kind: 'out',
      netAmount: part.value,
      netPartial: part,
      bucketPartial: part,
    });
  }

  // 3. Carpool inflows: owner-hosted member receipts (and leave refunds) by cash date, plus future unpaid receivables by period start.
  for (const sub of full.subscriptions) {
    if (sub.share?.role !== 'owner') continue;
    for (const m of sub.share.members) {
      for (const p of memberCashFlows(m)) {
        if (p.amount === 0 || p.date < from || p.date > to) continue;
        const fxDate = p.date <= today ? p.date : undefined;
        const inflow = convertedTotal(full, p.amount, p.currency, fxDate);
        if (!inflow.known && !inflow.incomplete) continue;
        const netPartial = scaleTotal(inflow, -1);
        rows.push({
          sub,
          date: p.date,
          kind: 'carpool',
          netAmount: netPartial.value,
          netPartial,
          bucketPartial: inflow,
          ...(p.date > today ? { projected: true } : {}),
        });
      }
      if (to > today && !m.exempt) {
        const ledger = memberLedger(sub, m, today, collectCcy, to);
        for (const p of ledger.periods) {
          if (isSettled(p) || !(p.due > 0) || p.from <= today || p.from < from || p.from > to) continue;
          const inflow = convertedTotal(full, p.due, p.currency, undefined);
          if (!inflow.known && !inflow.incomplete) continue;
          const netPartial = scaleTotal(inflow, -1);
          rows.push({
            sub,
            date: p.from,
            kind: 'carpool',
            netAmount: netPartial.value,
            netPartial,
            bucketPartial: inflow,
            projected: true,
          });
        }
      }
    }
  }

  // 4. Proxy inflows: recorded receipts by receipt date (excluding opening/zero), plus future unpaid proxy receivables by charge date.
  for (const sub of full.subscriptions) {
    if (!sub.proxy) continue;
    for (const r of sub.proxy.receipts ?? []) {
      if (r.opening || r.amount === 0 || r.date < from || r.date > to) continue;
      const fxDate = r.date <= today ? r.date : undefined;
      const inflow = convertedTotal(full, r.amount, r.currency, fxDate);
      if (!inflow.known && !inflow.incomplete) continue;
      const netPartial = scaleTotal(inflow, -1);
      rows.push({
        sub,
        date: r.date,
        kind: 'proxy',
        netAmount: netPartial.value,
        netPartial,
        bucketPartial: inflow,
        ...(r.date > today ? { projected: true } : {}),
      });
    }
    if (to > today) {
      const ledger = proxyLedger(sub, today, to);
      for (const p of ledger.periods) {
        if (isSettled(p) || !(p.due > 0) || p.from <= today || p.from < from || p.from > to) continue;
        const inflow = convertedTotal(full, p.due, p.currency, undefined);
        if (!inflow.known && !inflow.incomplete) continue;
        const netPartial = scaleTotal(inflow, -1);
        rows.push({
          sub,
          date: p.from,
          kind: 'proxy',
          netAmount: netPartial.value,
          netPartial,
          bucketPartial: inflow,
          projected: true,
        });
      }
    }
  }

  rows.sort((a, b) => a.date.localeCompare(b.date) || a.sub.id.localeCompare(b.sub.id));
  return rows;
}

function buildBucket(rows: readonly NetFlowRow[], useNet = false): NetBreakdownBucket {
  const bySub = new Map<string, { sub: Subscription; magnitude: number; incomplete: boolean }>();
  for (const r of rows) {
    const part = useNet ? r.netPartial : r.bucketPartial;
    const prev = bySub.get(r.sub.id) ?? { sub: r.sub, magnitude: 0, incomplete: false };
    prev.magnitude += part.value;
    prev.incomplete ||= part.incomplete;
    bySub.set(r.sub.id, prev);
  }
  const subs = [...bySub.values()].sort((a, b) => Math.abs(b.magnitude) - Math.abs(a.magnitude) || a.sub.id.localeCompare(b.sub.id)).map((x) => x.sub);
  return {
    total: sumTotals(rows.map((r) => (useNet ? r.netPartial : r.bucketPartial))),
    subs,
  };
}

function buildBreakdown(rows: readonly NetFlowRow[]): NetBreakdown {
  const outRows = rows.filter((r) => r.kind === 'out');
  const carpoolRows = rows.filter((r) => r.kind === 'carpool');
  const proxyRows = rows.filter((r) => r.kind === 'proxy');
  return {
    out: buildBucket(outRows),
    carpool: buildBucket(carpoolRows),
    proxy: buildBucket(proxyRows),
    net: buildBucket(rows, true),
  };
}

/** Earliest relevant date across all subscriptions (including proxies, transfers and receipts). */
function earliestNetDate(full: AppState, today: string): string {
  let first = today;
  const pick = (d?: string) => {
    if (d && d < first) first = d;
  };
  for (const s of full.subscriptions) {
    pick(s.start);
    for (const tr of s.transfers ?? []) pick(tr.date);
    if (s.share?.role === 'owner') {
      for (const m of s.share.members) {
        for (const p of memberCashFlows(m)) pick(p.date);
      }
    }
    if (s.proxy) {
      for (const r of s.proxy.receipts ?? []) {
        if (!r.opening && r.amount !== 0) pick(r.date);
      }
    }
  }
  return first;
}

/**
 * Year-level real net spend = full card outflows (all subscriptions + transfers) minus received inflows (carpool + proxy).
 * Future dates use projected charges and unpaid future receivables.
 */
export function netYearOutlook(state: AppState, today: string, year = Number(today.slice(0, 4))): NetYearOutlook {
  const full = resolveState(state);
  const y = year;
  const yearRows = collectRows(full, `${y}-01-01`, `${y}-12-31`, today, true);
  const through = y === Number(today.slice(0, 4)) ? today : `${y}-12-31`;
  const md = through.slice(5) === '02-29' ? '02-28' : through.slice(5);
  const lastThrough = `${y - 1}-${md}`;
  const ytdRows = collectRows(full, `${y}-01-01`, through, today, true);
  const prevRows = collectRows(full, `${y - 1}-01-01`, lastThrough, today, true);
  const ytdTotal = rowNetTotal(ytdRows);
  const prevTotal = rowNetTotal(prevRows);
  const change: Comparison | undefined = !prevRows.length
    ? undefined
    : ytdTotal.incomplete || prevTotal.incomplete
      ? { amount: NaN, percent: NaN }
      : compare(ytdTotal.value, prevTotal.value);
  const breakdown = buildBreakdown(yearRows);
  const inTotal = sumTotals([breakdown.carpool.total, breakdown.proxy.total]);
  return {
    year: String(y),
    current: netSpan(yearRows, today),
    breakdown,
    outTotal: breakdown.out.total,
    inTotal,
    months: Array.from({ length: 12 }, (_, i) => {
      const m = `${y}-${String(i + 1).padStart(2, '0')}`;
      return netMonth(
        yearRows.filter((r) => r.date.startsWith(m)),
        m,
        today,
      );
    }),
    samePeriod: {
      through,
      previousThrough: lastThrough,
      amount: ytdTotal.value,
      previous: prevTotal.value,
      change,
      partial: { amount: ytdTotal, previous: prevTotal },
    },
  };
}

/** All-time real net spend from the earliest subscription/cash flow through today (no future projections). */
export function netAllOutlook(state: AppState, today: string): NetAllOutlook {
  const full = resolveState(state);
  const first = earliestNetDate(full, today);
  const rows = collectRows(full, first, today, today, false);
  const since = rows.reduce((m, r) => (r.date < m ? r.date : m), today);
  const months: MonthCash[] = [];
  for (let m = since.slice(0, 7); m <= today.slice(0, 7); m = addMonths(`${m}-01`, 1).slice(0, 7)) {
    months.push(
      netMonth(
        rows.filter((r) => r.date.startsWith(m)),
        m,
        today,
      ),
    );
  }
  const byYear = new Map<string, NetFlowRow[]>();
  for (const r of rows) {
    const y = r.date.slice(0, 4);
    byYear.set(y, [...(byYear.get(y) ?? []), r]);
  }
  const years = [...new Set(months.map((m) => m.month.slice(0, 4)))].map((year) => ({
    year,
    ...netSpan(byYear.get(year) ?? [], today),
  }));
  const breakdown = buildBreakdown(rows);
  const inTotal = sumTotals([breakdown.carpool.total, breakdown.proxy.total]);
  return {
    since,
    total: rowNetTotal(rows),
    outTotal: breakdown.out.total,
    inTotal,
    breakdown,
    months,
    years,
  };
}

/** Coverage [from, until) for a charge, matching metrics.ts `cashVsAccrual`. */
function chargeCoverage(c: Charge): [string, string] {
  const s = c.sub;
  if (s.cycle.unit === 'lifetime') return [c.date, addDays(c.date, 1)];
  if (s.chargeLeadDays || s.renewalHistory?.length) {
    const period = chargeServicePeriod(s, c.date, c.serviceDate);
    return [period.from, s.end && s.end < period.until ? addDays(s.end, 1) : period.until];
  }
  const horizon = addDays(c.date, Math.round(cycleDays(s.cycle) * 3) + 31);
  const next = chargesBetween(
    { ...s, stop: undefined, end: undefined, bundleAvail: undefined, status: s.status === 'paused' || s.status === 'terminated' ? 'active' : s.status },
    addDays(c.date, 1),
    horizon,
    '9999-12-31',
  ).find((charge) => !charge.kind)?.date;
  let end = next ?? nthCharge(c.date, s.cycle, 1);
  if (s.end && addDays(s.end, 1) < end) end = addDays(s.end, 1);
  return [c.date, end];
}

/** Spread an FxTotal across monthly rows over half-open span [a, b). */
function spreadAcrossMonths(rows: Map<string, NetCashAccrual>, a: string, b: string, part: FxTotal): void {
  if (!part.known && !part.incomplete) return;
  const days = Math.max(1, diffDays(a, b));
  let cur = a;
  while (cur < b) {
    const mEnd = addDays(monthEnd(cur.slice(0, 7)), 1);
    const segEnd = mEnd < b ? mEnd : b;
    const row = rows.get(cur.slice(0, 7));
    if (row) {
      const slice = scaleTotal(part, diffDays(cur, segEnd) / days);
      row.partial.accrual = sumTotals([row.partial.accrual, slice]);
      row.accrual = row.partial.accrual.value;
    }
    cur = segEnd;
  }
}

/**
 * Net cash vs net accrual:
 * - Cash bar = monthly net spend (full card outflows + transfers − carpool & proxy inflows; negative when inflows exceed outflows).
 * - Accrual line = net cost spread per month (full outflows spread by service coverage, minus carpool & proxy inflows spread by their covered periods).
 */
export function netCashVsAccrual(state: AppState, today: string, back: number, fwd: number): NetCashAccrual[] {
  const full = resolveState(state);
  const first = addMonths(today.slice(0, 8) + '01', -back);
  const last = monthEnd(addMonths(today.slice(0, 8) + '01', fwd).slice(0, 7));
  const rows = new Map<string, NetCashAccrual>();
  for (let i = 0; i <= back + fwd; i++) {
    const m = addMonths(first, i).slice(0, 7);
    rows.set(m, {
      month: m,
      cash: 0,
      accrual: 0,
      partial: { cash: emptyTotal(), accrual: emptyTotal() },
      projected: m > today.slice(0, 7),
    });
  }

  const addCash = (month: string, part: FxTotal) => {
    const row = rows.get(month);
    if (!row || (!part.known && !part.incomplete)) return;
    row.partial.cash = sumTotals([row.partial.cash, part]);
    row.cash = row.partial.cash.value;
  };

  // 1. Cash bars: full charges (same separate-settlement rule as cashVsAccrual) + transfers − inflows
  for (const s of full.subscriptions) {
    for (const c of subCashCharges(s, first, last, today)) {
      addCash(c.date.slice(0, 7), chargeTotal(full, c));
    }
  }
  for (const r of transferRows(full, first, last, today)) {
    addCash(r.date.slice(0, 7), amountTotal(r.transfer.amount * transferSign(r.transfer), r.transfer.currency, r.amount));
  }
  // Inflows in cash bars: reuse collectRows's carpool + proxy rows so cash matches netYearOutlook exactly
  const inflowRows = collectRows(full, first, last, today, true).filter((r) => r.kind === 'carpool' || r.kind === 'proxy');
  for (const r of inflowRows) addCash(r.date.slice(0, 7), r.netPartial);

  // 2. Accrual line: outflows spread over service coverage (skip lifetime, like cashVsAccrual)
  const lookback = addMonths(first, -24);
  for (const s of full.subscriptions) {
    for (const c of subCharges(s, lookback, last, today)) {
      if (c.sub.cycle.unit === 'lifetime') continue;
      const part = chargeTotal(full, c);
      if (!part.known && !part.incomplete) continue;
      const [a, b] = chargeCoverage(c);
      if (b <= first || a > last) continue;
      spreadAcrossMonths(rows, a, b, part);
    }
  }

  // 3. Accrual line: subtract carpool & proxy inflows spread over their covered periods
  const collectCcy = collectCurrencyOf(full.settings);
  for (const s of full.subscriptions) {
    if (s.share?.role === 'owner') {
      for (const m of s.share.members) {
        const ledger = memberLedger(s, m, today, collectCcy, last);
        for (const p of ledger.periods) {
          if (currentPhase(s, p.from).cycle.unit === 'lifetime') continue;
          const a = p.from;
          const b = addDays(p.until, 1);
          if (b <= first || a > last) continue;
          if (p.status === 'paid') {
            if (!p.receipt?.opening && p.share && p.share > 0) {
              const fxDate = p.receipt!.date <= today ? p.receipt!.date : undefined;
              const inflow = convertedTotal(full, p.share, p.receipt!.currency, fxDate);
              spreadAcrossMonths(rows, a, b, scaleTotal(inflow, -1));
            }
          } else if (!isSettled(p) && p.due > 0 && p.from > today && !m.exempt) {
            const inflow = convertedTotal(full, p.due, p.currency, undefined);
            spreadAcrossMonths(rows, a, b, scaleTotal(inflow, -1));
          }
        }
        // Unmatched receipts (e.g. join date moved) still reduce accrual in their receipt month
        for (const rec of ledger.unmatched) {
          if (!('amount' in rec) || rec.opening || rec.amount === 0 || rec.date < first || rec.date > last) continue;
          const row = rows.get(rec.date.slice(0, 7));
          if (!row) continue;
          const fxDate = rec.date <= today ? rec.date : undefined;
          const inflow = convertedTotal(full, rec.amount, rec.currency, fxDate);
          row.partial.accrual = sumTotals([row.partial.accrual, scaleTotal(inflow, -1)]);
          row.accrual = row.partial.accrual.value;
        }
        // Leave refund adds back cost in its refund month
        if (m.leaveRefund && m.leaveRefund.amount > 0 && m.leaveRefund.date >= first && m.leaveRefund.date <= last) {
          const row = rows.get(m.leaveRefund.date.slice(0, 7));
          if (row) {
            const fxDate = m.leaveRefund.date <= today ? m.leaveRefund.date : undefined;
            const refund = convertedTotal(full, m.leaveRefund.amount, m.leaveRefund.currency, fxDate);
            row.partial.accrual = sumTotals([row.partial.accrual, refund]);
            row.accrual = row.partial.accrual.value;
          }
        }
      }
    }

    if (s.proxy) {
      const ledger = proxyLedger(s, today, last);
      for (const p of ledger.periods) {
        const ph = currentPhase(s, p.from);
        if (ph.cycle.unit === 'lifetime') continue;
        const a = p.from;
        const b = p.until > p.from ? addDays(p.until, 1) : nthCharge(p.from, ph.cycle, 1);
        if (b <= first || a > last) continue;
        if (p.status === 'paid') {
          if (!p.receipt?.opening && p.share && p.share > 0) {
            const fxDate = p.receipt!.date <= today ? p.receipt!.date : undefined;
            const inflow = convertedTotal(full, p.share, p.receipt!.currency, fxDate);
            spreadAcrossMonths(rows, a, b, scaleTotal(inflow, -1));
          }
        } else if (!isSettled(p) && p.due > 0 && p.from > today) {
          const inflow = convertedTotal(full, p.due, p.currency, undefined);
          spreadAcrossMonths(rows, a, b, scaleTotal(inflow, -1));
        }
      }
      for (const rec of ledger.unmatched) {
        if (!('amount' in rec) || rec.opening || rec.amount === 0 || rec.date < first || rec.date > last) continue;
        const row = rows.get(rec.date.slice(0, 7));
        if (!row) continue;
        const fxDate = rec.date <= today ? rec.date : undefined;
        const inflow = convertedTotal(full, rec.amount, rec.currency, fxDate);
        row.partial.accrual = sumTotals([row.partial.accrual, scaleTotal(inflow, -1)]);
        row.accrual = row.partial.accrual.value;
      }
    }
  }

  return [...rows.values()];
}

/** Next 90 days net due = full scheduled charges (all subscriptions, excluding prepaid separate bills) minus unpaid receivables due in (today, today+90]. */
export function netNext90(state: AppState, today: string): NetNext90 {
  const full = resolveState(state);
  const from = addDays(today, 1);
  const to = addDays(today, 90);
  const collectCcy = collectCurrencyOf(full.settings);

  const outParts: FxTotal[] = [];
  for (const s of full.subscriptions) {
    for (const c of subCharges(s, from, to, today)) {
      if (c.paidOn) continue;
      outParts.push(chargeTotal(full, c));
    }
  }

  const inParts: FxTotal[] = [];
  for (const s of full.subscriptions) {
    if (s.share?.role === 'owner') {
      for (const m of s.share.members) {
        if (m.exempt) continue;
        for (const p of memberLedger(s, m, today, collectCcy, to).periods) {
          if (isSettled(p) || !(p.due > 0) || p.from < from || p.from > to) continue;
          inParts.push(convertedTotal(full, p.due, p.currency, undefined));
        }
      }
    }
    if (s.proxy) {
      for (const p of proxyLedger(s, today, to).periods) {
        if (isSettled(p) || !(p.due > 0) || p.from < from || p.from > to) continue;
        inParts.push(convertedTotal(full, p.due, p.currency, undefined));
      }
    }
  }

  const outTotal = sumTotals(outParts);
  const inTotal = sumTotals(inParts);
  return {
    out: outTotal,
    in: inTotal,
    net: sumTotals([outTotal, scaleTotal(inTotal, -1)]),
  };
}
