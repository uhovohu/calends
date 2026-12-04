import { addMonths, chargesBetween, collectCurrencyOf, memberLedger, type Charge } from './billing.ts';
import { resolveState } from './bundle.ts';
import { memberCashFlows } from './carpool.ts';
import { amountTotal, chargeTotal, convertedTotal, emptyTotal, scaleTotal, sumTotals, type FxTotal } from './fx-total.ts';
import { monthEnd } from './metrics.ts';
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
  years: Array<CashSpan & { year: string; out: FxTotal; in: FxTotal }>;
}

export interface NetMonthlyCash {
  month: string;
  out: number;
  in: number;
  net: number;
  partial: { out: FxTotal; in: FxTotal; net: FxTotal };
  projected: boolean;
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
  const years = [...new Set(months.map((m) => m.month.slice(0, 4)))].map((year) => {
    const yrRows = byYear.get(year) ?? [];
    return {
      year,
      ...netSpan(yrRows, today),
      out: sumTotals(yrRows.filter((r) => r.kind === 'out').map((r) => r.bucketPartial)),
      in: sumTotals(yrRows.filter((r) => r.kind === 'carpool' || r.kind === 'proxy').map((r) => r.bucketPartial)),
    };
  });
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

/**
 * Monthly net cash flow:
 * - out = full card outflows (all subscriptions + second-hand transfers).
 * - in = carpool member & proxy inflows received (plus future unpaid receivables).
 * - net = out − in (negative when inflows exceed outflows).
 */
export function netMonthlyCash(state: AppState, today: string, back: number, fwd: number): NetMonthlyCash[] {
  const full = resolveState(state);
  const first = addMonths(today.slice(0, 8) + '01', -back);
  const last = monthEnd(addMonths(today.slice(0, 8) + '01', fwd).slice(0, 7));
  const byMonth = new Map<string, NetFlowRow[]>();
  const months: string[] = [];
  for (let i = 0; i <= back + fwd; i++) {
    const m = addMonths(first, i).slice(0, 7);
    months.push(m);
    byMonth.set(m, []);
  }

  for (const r of collectRows(full, first, last, today, true)) {
    byMonth.get(r.date.slice(0, 7))?.push(r);
  }

  return months.map((m) => {
    const list = byMonth.get(m) ?? [];
    const outPartial = list.length ? sumTotals(list.filter((r) => r.kind === 'out').map((r) => r.bucketPartial)) : emptyTotal();
    const inPartial = list.length ? sumTotals(list.filter((r) => r.kind === 'carpool' || r.kind === 'proxy').map((r) => r.bucketPartial)) : emptyTotal();
    const netPartial = list.length ? rowNetTotal(list) : emptyTotal();
    return {
      month: m,
      out: outPartial.value,
      in: inPartial.value,
      net: netPartial.value,
      partial: { out: outPartial, in: inPartial, net: netPartial },
      projected: m > today.slice(0, 7),
    };
  });
}
