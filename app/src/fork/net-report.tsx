// 本仓库自加：报表顶部的真实净支出三张卡（付出去 − 收回来）与分割线。
// 逻辑独立在 fork/，上游 Report.tsx 只留一处调用；关掉设置里的开关后返回 null，完全恢复上游原版。
import { useMemo } from 'react';
import { diffDays } from '../../../shared/billing.ts';
import { flow, money, moneyTick, monthLabel } from '../../../shared/format.ts';
import { formatTotal, scaleTotal, sumTotals, totalNote, type FxTotal } from '../../../shared/fx-total.ts';
import { t } from '../../../shared/i18n.ts';
import { netAllOutlook, netMonthlyCash, netYearOutlook } from '../../../shared/net-spend.ts';
import { cumulativeTrend } from '../../../shared/scope-report.ts';
import type { AppState, Subscription } from '../../../shared/types.ts';
import { CopyImageButton } from '../components/CopyImageButton.tsx';
import { FxAmount } from '../components/FxAmount.tsx';
import { copyParts } from '../components/copy.tsx';
import { SubIcon } from '../components/marks.tsx';
import { CardTitle, Metric, MetricCards } from '../components/ui.tsx';
import { go } from '../router.ts';
import { useNetReport } from './fork.tsx';
import { NetAreaChart, NetBarLine } from './net-charts.tsx';

const mLabel = (m: string) => (m.endsWith('-01') ? t('report.axis.year', { yy: m.slice(2, 4), year: m.slice(0, 4) }) : monthLabel(m, { year: false }));

/** 项数在前，后面跟最多 3 个订阅图标，点开详情；一行放不下时截掉图标，不换行 */
function SubsNote({ lead, subs, onOpen }: { lead: string | false; subs: Subscription[]; onOpen: (s: Subscription) => void }) {
  return (
    <div className="ins-subs" style={{ flexWrap: 'nowrap', alignItems: 'center', overflow: 'hidden' }} data-snapshot-list>
      {lead && <small style={{ marginRight: 2, whiteSpace: 'nowrap' }}>{lead}</small>}
      {subs.slice(0, 3).map((s) => (
        <button type="button" data-snapshot-keep key={s.id} onClick={() => onOpen(s)} title={s.name} aria-label={s.name}>
          <SubIcon sub={s} size={18} />
        </button>
      ))}
    </div>
  );
}

/** 年度真实净支出头部卡 */
function NetHero({ state, today, year }: { state: AppState; today: string; year: number }) {
  const base = state.settings.baseCurrency;
  const r = useMemo(() => netYearOutlook(state, today, year), [state, today, year]);
  const cur = Number(today.slice(0, 4));
  const change = r.samePeriod.change;
  const delta = change?.amount ?? NaN;
  const hasDelta = !!change && Number.isFinite(delta);
  const trend = useMemo(() => cumulativeTrend(r.months, today), [r, today]);
  const peak = r.months.reduce((a, m) => (m.total > a.total ? m : a), r.months[0]);
  const amount = (total: Parameters<typeof formatTotal>[0]) => formatTotal(total, base, { direction: -1, compact: true });
  const arrow = (v: number) => (!Number.isFinite(v) ? '—' : `${v > 0.005 ? '↑' : v < -0.005 ? '↓' : ''} ${money(Math.abs(v), base, { compact: true })}`.trim());
  return (
    <div className="card hero-card copy-card fork-net-hero" data-copy-card>
      <div className="copy-corner">
        <CopyImageButton hover />
      </div>
      <div className="hero-l">
        <CardTitle as="div" className="stat-label">
          {t('fork.net.heroLabel')}
        </CardTitle>
        <div className="hero-num">
          <FxAmount total={r.current.partial.total} ccy={base} direction={-1} />
        </div>
        <div className="hero-delta muted">
          {t('fork.net.breakdownSub', {
            out: formatTotal(r.outTotal, base, { compact: true }),
            in: formatTotal(r.inTotal, base, { compact: true }),
          })}
        </div>
        {hasDelta && (
          <div className="hero-delta stmt-delta">
            <span className={delta > 0.5 ? 'up' : delta < -0.5 ? 'down' : ''}>{copyParts(arrow(delta))}</span>
            {t(year === cur ? 'report.year.vsLast' : 'report.year.vsPrev')}
          </div>
        )}
        <MetricCards plain>
          {(year === cur || (year < cur && Math.abs(r.current.pending) > 0.005)) && (
            <>
              <Metric label={t('fork.net.paid')} value={formatTotal(r.current.partial.paid, base, { direction: -1, compact: true, main: true })} />
              <Metric label={t('fork.net.pending')} value={formatTotal(r.current.partial.pending, base, { direction: -1, compact: true, main: true })} />
            </>
          )}
          <Metric
            label={t('report.hero.avg')}
            value={formatTotal(scaleTotal(r.current.partial.total, 1 / 12), base, { direction: -1, compact: true, main: true })}
          />
          <Metric
            label={peak.total > 0.005 ? t('report.hero.peakAt', { when: monthLabel(peak.month, { year: false }) }) : t('report.hero.peak')}
            value={peak.total > 0.005 ? formatTotal(peak.partial.total, base, { direction: -1, compact: true, main: true }) : '—'}
          />
        </MetricCards>
      </div>
      <div className="hero-r">
        <NetAreaChart
          values={trend.values}
          fmt={(v) => moneyTick(v, base)}
          labels={r.months.map((m) => mLabel(m.month))}
          months={r.months.map((m) => m.month)}
          now={trend.now}
          tip={(i) => (
            <>
              <b>{monthLabel(r.months[i].month, { year: false })}</b> <span className="copy-gap" aria-hidden="true" />{' '}
              {copyParts(
                t(r.months[i].month === today.slice(0, 7) && Math.abs(r.months[i].pending) > 0.005 ? 'report.hero.tipNow' : 'report.hero.tip', {
                  month: amount(r.months[i].partial.total),
                  pending: amount(r.months[i].partial.pending),
                  total: amount(sumTotals(r.months.slice(0, i + 1).map((m) => m.partial.total))),
                }),
              )}
            </>
          )}
        />
      </div>
    </div>
  );
}

/** 全部模式累计真实净支出头部卡 */
function NetAllHero({ state, today }: { state: AppState; today: string }) {
  const base = state.settings.baseCurrency;
  const r = useMemo(() => netAllOutlook(state, today), [state, today]);
  const cum = r.months.reduce<number[]>((acc, m) => [...acc, (acc[acc.length - 1] ?? 0) + (Number.isFinite(m.total) ? m.total : 0)], []);
  const years = Math.max(1, (diffDays(r.since, today) + 1) / 365);
  const peak = r.years.reduce((a, y) => (y.paid > a.paid ? y : a), r.years[0]);
  const peakMonth = r.months.reduce((a, m) => (m.total > a.total ? m : a), r.months[0]);
  const amount = (total: Parameters<typeof formatTotal>[0]) => formatTotal(total, base, { direction: -1, compact: true });
  return (
    <div className="card hero-card copy-card fork-net-hero" data-copy-card>
      <div className="copy-corner">
        <CopyImageButton hover />
      </div>
      <div className="hero-l">
        <CardTitle as="div" className="stat-label">
          {t('fork.net.allLabel')}
        </CardTitle>
        <div className="hero-num">
          <FxAmount total={r.total} ccy={base} direction={-1} />
        </div>
        <div className="hero-delta muted">
          {t('fork.net.breakdownSub', {
            out: formatTotal(r.outTotal, base, { compact: true }),
            in: formatTotal(r.inTotal, base, { compact: true }),
          })}
        </div>
        <div className="hero-delta">{t('report.all.since', { date: monthLabel(r.since.slice(0, 7)) })}</div>
        <MetricCards plain>
          <Metric
            label={t('report.all.last12')}
            value={formatTotal(sumTotals(r.months.slice(-12).map((m) => m.partial.total)), base, { direction: -1, compact: true, main: true })}
          />
          <Metric label={t('report.all.avg')} value={formatTotal(scaleTotal(r.total, 1 / years), base, { direction: -1, compact: true, main: true })} />
          <Metric
            label={peak && peak.paid > 0.005 ? t('report.hero.peakAt', { when: t('report.pick.year', { year: peak.year }) }) : t('report.all.peak')}
            value={peak && peak.paid > 0.005 ? formatTotal(peak.partial.paid, base, { direction: -1, compact: true, main: true }) : '—'}
          />
          <Metric
            label={peakMonth && peakMonth.total > 0.005 ? t('report.hero.peakAt', { when: monthLabel(peakMonth.month) }) : t('report.hero.peak')}
            value={peakMonth && peakMonth.total > 0.005 ? formatTotal(peakMonth.partial.total, base, { direction: -1, compact: true, main: true }) : '—'}
          />
        </MetricCards>
      </div>
      <div className="hero-r">
        <NetAreaChart
          values={cum}
          fmt={(v) => moneyTick(v, base)}
          labels={r.months.map((m) => mLabel(m.month))}
          months={r.months.map((m) => m.month)}
          tip={(i) => (
            <>
              <b>{monthLabel(r.months[i].month)}</b> <span className="copy-gap" aria-hidden="true" />{' '}
              {copyParts(
                t('report.hero.tip', {
                  month: amount(r.months[i].partial.total),
                  total: amount(sumTotals(r.months.slice(0, i + 1).map((m) => m.partial.total))),
                }),
              )}
            </>
          )}
        />
      </div>
    </div>
  );
}

/** 真实净支出明细：付出去 / 合租收回 / 代付收回 / 净支出 */
function NetBreakdownCard({ state, today, year, onOpen }: { state: AppState; today: string; year: number | null; onOpen: (s: Subscription) => void }) {
  const base = state.settings.baseCurrency;
  const b = useMemo(() => (year === null ? netAllOutlook(state, today).breakdown : netYearOutlook(state, today, year).breakdown), [state, today, year]);
  const fmt = (total: FxTotal, direction: 1 | -1) =>
    total.incomplete ? formatTotal(total, base, { direction, compact: true, main: true }) : flow(total.value * direction, base, { decimals: 0 });
  const slots = [
    {
      key: 'out',
      label: t('fork.net.out'),
      bucket: b.out,
      direction: -1 as const,
      cls: b.out.total.incomplete || Math.abs(b.out.total.value) < 0.5 ? '' : b.out.total.value > 0 ? 'loss' : 'gain',
    },
    {
      key: 'carpool',
      label: t('fork.net.carpoolIn'),
      bucket: b.carpool,
      direction: 1 as const,
      cls: b.carpool.total.incomplete || Math.abs(b.carpool.total.value) < 0.5 ? '' : b.carpool.total.value > 0 ? 'gain' : 'loss',
    },
    {
      key: 'proxy',
      label: t('fork.net.proxyIn'),
      bucket: b.proxy,
      direction: 1 as const,
      cls: b.proxy.total.incomplete || Math.abs(b.proxy.total.value) < 0.5 ? '' : b.proxy.total.value > 0 ? 'gain' : 'loss',
    },
    {
      key: 'net',
      label: t('fork.net.netSpend'),
      bucket: b.net,
      direction: -1 as const,
      cls: b.net.total.incomplete || b.net.total.value >= -0.5 ? '' : 'gain',
    },
  ];
  return (
    <div className="card copy-card" data-copy-card>
      <div className="card-h">
        <CardTitle as="h3">{t(year === null ? 'fork.net.allDetailTitle' : 'fork.net.detailTitle')}</CardTitle>
        <div className="copy-tools">
          <CopyImageButton hover />
        </div>
      </div>
      <MetricCards inline>
        {slots.map((s) => (
          <Metric
            key={s.key}
            label={s.label}
            value={fmt(s.bucket.total, s.direction)}
            valueClassName={s.cls}
            note={
              totalNote(s.bucket.total) ||
              (s.bucket.subs.length > 0 && <SubsNote lead={t('report.year.count', { count: s.bucket.subs.length })} subs={s.bucket.subs} onOpen={onOpen} />)
            }
          />
        ))}
      </MetricCards>
    </div>
  );
}

/** 净现金流卡：按月（全部模式按年）画净支出柱，右侧显示所选范围的总支出与总收入 */
function NetCashCard({ state, today, year }: { state: AppState; today: string; year: number | null }) {
  const base = state.settings.baseCurrency;
  const cur = Number(today.slice(0, 4));
  const allNet = useMemo(() => (year === null ? netAllOutlook(state, today) : undefined), [year, state, today]);
  const from = year ?? Math.min(cur, Number(allNet!.since.slice(0, 4)));
  const back = (cur - from) * 12 + Number(today.slice(5, 7)) - 1;
  const fwd = year === null ? 0 : (year - from) * 12 + 11 - back;
  const rows = useMemo(() => {
    if (allNet) {
      return allNet.years.map((y) => ({
        month: y.year,
        out: y.out,
        in: y.in,
        net: y.partial.total,
        projected: false,
      }));
    }
    return netMonthlyCash(state, today, back, fwd).map((r) => ({
      month: r.month,
      out: r.partial.out,
      in: r.partial.in,
      net: r.partial.net,
      projected: r.projected,
    }));
  }, [allNet, state, today, back, fwd]);
  const summary = useMemo(
    () => (allNet ? { out: allNet.outTotal, in: allNet.inTotal } : { out: sumTotals(rows.map((r) => r.out)), in: sumTotals(rows.map((r) => r.in)) }),
    [rows, allNet],
  );
  const periods = rows.map((r) => r.month);
  const hasInflowBar = rows.some((r) => r.net.value <= -0.5);
  return (
    <div className="card copy-card net-cash" data-copy-card>
      <div className="card-h">
        <CardTitle as="h3">{t('fork.net.cashTitle')}</CardTitle>
        <div className="copy-tools">
          <CopyImageButton hover />
          <div className="legend-inline">
            <span>
              <i style={{ background: 'var(--chart-ink)' }} />
              {t('fork.net.legendCash')}
            </span>
            {hasInflowBar && (
              <span>
                <i style={{ background: 'var(--gain)' }} />
                {t('fork.net.legendInflow')}
              </span>
            )}
          </div>
        </div>
      </div>
      <div className="cash-grid">
        <NetBarLine
          bars={rows.map((r) => r.net.value)}
          fmt={(v, i) => (rows[i].net.incomplete ? '' : moneyTick(v, base))}
          showNegVal
          onPick={(i) => go(year === null ? `calendar?year=${periods[i]}` : `calendar?month=${periods[i]}`)}
          future={rows.map((r) => r.projected)}
          labels={periods.map((m) => (year === null ? m : mLabel(m)))}
          months={year === null ? undefined : periods}
          tip={(i) => (
            <>
              <b>{year === null ? t('report.pick.year', { year: rows[i].month }) : monthLabel(rows[i].month)}</b>
              {copyParts(rows[i].projected ? t('report.cash.forecast') : '')}
              <div>{t('fork.net.tipOut', { amount: formatTotal(rows[i].out, base, { direction: -1, compact: true }) })}</div>
              <div>{t('fork.net.tipIn', { amount: formatTotal(rows[i].in, base, { direction: 1, compact: true }) })}</div>
              <div>{t('fork.net.tipNet', { amount: formatTotal(rows[i].net, base, { direction: -1, compact: true }) })}</div>
              <div>{t(year === null ? 'report.cash.openYear' : 'report.cash.open').trim()}</div>
            </>
          )}
        />
        <MetricCards inline>
          <Metric
            label={t('fork.net.totalOut')}
            value={<FxAmount total={summary.out} direction={-1} ccy={base} compact />}
            valueClassName={summary.out.incomplete || Math.abs(summary.out.value) < 0.5 ? '' : summary.out.value > 0 ? 'loss' : 'gain'}
            note={totalNote(summary.out) ? <small>{totalNote(summary.out)}</small> : undefined}
          />
          <Metric
            label={t('fork.net.totalIn')}
            value={<FxAmount total={summary.in} direction={1} ccy={base} compact />}
            valueClassName={summary.in.incomplete || Math.abs(summary.in.value) < 0.5 ? '' : summary.in.value > 0 ? 'gain' : 'loss'}
            note={totalNote(summary.in) ? <small>{totalNote(summary.in)}</small> : undefined}
          />
        </MetricCards>
      </div>
    </div>
  );
}

/** 报表顶部入口：开关打开时渲染真实净支出三张卡与分割线，关掉返回 null */
export function NetReportSection({ state, today, year, onOpen }: { state: AppState; today: string; year: number | null; onOpen: (s: Subscription) => void }) {
  const [netOn] = useNetReport();
  if (!netOn) return null;
  return (
    <>
      {year === null ? <NetAllHero state={state} today={today} /> : <NetHero state={state} today={today} year={year} />}
      <NetBreakdownCard state={state} today={today} year={year} onOpen={onOpen} />
      <NetCashCard state={state} today={today} year={year} />
      <div className="report-divider" role="separator">
        <span>{t('fork.net.divider')}</span>
      </div>
    </>
  );
}
