// 本仓库自加的钱包显示：不按月平均，只说真要扣的钱。
// 原版逻辑不动，由设置里的开关切换；开着用这里，关掉回到原版。单独成文件，合并上游时不冲突。
import { useSyncExternalStore, type ReactNode } from 'react';
import { addDays, addMonths, chargeMethodId, diffDays, convert, runwayFor, type Charge, type Runway } from '../../../shared/billing.ts';
import { amountTotal, formatTotal, sumTotals, totalNote, type FxTotal } from '../../../shared/fx-total.ts';
import { cnDateAuto, money, numericDate } from '../../../shared/format.ts';
import { t } from '../../../shared/i18n.ts';
import type { AppState, PaymentMethod } from '../../../shared/types.ts';
import { FxAmount } from '../components/FxAmount.tsx';
import { Toggle } from '../components/inputs.tsx';
import { Cell, Group } from '../components/ui.tsx';
import { allCharges } from '../derive.ts';
import { storageKey } from '../base.ts';

// 开关存在本机浏览器：不进上游的同步配置清单（那份清单还决定 MCP 接口说明），合并上游时不冲突；换设备默认是开
const listeners = new Set<() => void>();
function useSwitch(name: string): [boolean, (on: boolean) => void] {
  const key = storageKey(`fork:${name}`);
  const read = () => {
    try {
      return localStorage.getItem(key) !== 'off';
    } catch {
      return true;
    }
  };
  const on = useSyncExternalStore(
    (fn) => {
      listeners.add(fn);
      return () => listeners.delete(fn);
    },
    read,
    () => true,
  );
  const set = (v: boolean) => {
    try {
      if (v) localStorage.removeItem(key);
      else localStorage.setItem(key, 'off');
    } catch {
      /* 无痕模式 */
    }
    listeners.forEach((fn) => fn());
  };
  return [on, set];
}

/** 报表顶部的真实净支出三张卡开没开；默认开 */
export const useNetReport = () => useSwitch('report-net');

/** 钱包按真实扣款显示开没开；默认开 */
export const useSimpleWallet = () => useSwitch('wallet-simple');

/** 本月最后一天，如 2026-12-31 */
export const monthEnd = (today: string) => addDays(addMonths(`${today.slice(0, 7)}-01`, 1), -1);

/** 这个支付方式从今天到月底真要扣的钱（最后 3 天截到下个月月底）：今天没过完，今天的也算；代付也从这张卡扣，一并算；退款、调整、失败的不算 */
export function methodUpcoming(state: AppState, m: PaymentMethod, today: string): { charges: Charge[]; total: FxTotal; end: string } {
  // 月底最后 3 天，本月剩的几笔加上下个月整月一起算，截到下个月月底
  const end = diffDays(today, monthEnd(today)) < 3 ? monthEnd(addMonths(`${today.slice(0, 7)}-01`, 1)) : monthEnd(today);
  const charges = allCharges(state, today, end, today, true).filter((c) => chargeMethodId(c) === m.id && !c.kind && c.amount > 0);
  return { charges, end, total: sumTotals(charges.map((c) => amountTotal(c.amount, c.currency, convert(c.amount, c.currency, m.currency, state.fx)))) };
}

/** 余额账户：下一笔扣款；余额不够时，要充多少才够付不够的那一笔（账户币种） */
export function runwayNext(r: Runway): { next?: Runway['forecast'][number]; topUp?: number } {
  const next = r.upcoming[0];
  const sf = r.shortfall;
  if (!sf) return { next };
  // 不够的那笔可能就在今天：不在推演列表里，在 dueToday 里
  const hit = [...r.dueToday, ...r.forecast].find((f) => f.date === sf.date && f.sub.id === sf.sub.id);
  return { next, topUp: hit && r.beforeShortfall != null ? hit.amountInMethod - r.beforeShortfall : undefined };
}

/** 总览钱包一行的说明：余额账户写哪天前要充多少；没记余额的写 30 天内要扣多少 */
export function briefStatus(state: AppState, m: PaymentMethod, r: Runway | undefined, today: string): string {
  if (!r) {
    const { charges, total, end } = methodUpcoming(state, m, today);
    if (!charges.length) return t('fork.wallet.noUpcoming', { end: cnDateAuto(end, today) });
    return t('fork.wallet.upcoming', {
      end: cnDateAuto(end, today),
      amount: formatTotal(total, m.currency, { compact: true }),
      date: cnDateAuto(charges[0].date, today),
    });
  }
  const balance = formatTotal(r.partial.current, m.currency, { compact: true });
  if (r.incomplete) return t('fork.wallet.balance', { amount: balance, status: totalNote(r.partial.current) });
  if (!r.shortfall) return t('fork.wallet.balance', { amount: balance, status: t('overview.wallet.enough') });
  const amount = money(runwayNext(r).topUp ?? NaN, m.currency);
  const date = cnDateAuto(r.shortfall.date, today);
  return t('fork.wallet.balance', {
    amount: balance,
    status: r.coveredCharges ? t('fork.wallet.covered', { count: r.coveredCharges, date, amount }) : t('fork.wallet.mustTopUp', { date, amount }),
  });
}

/** 钱包详情里余额下面那行：下一笔扣款 */
export function nextLine(r: Runway, m: PaymentMethod, today: string): string {
  const { next } = runwayNext(r);
  return next ? t('fork.wallet.next', { date: cnDateAuto(next.date, today), amount: money(-next.amountInMethod, m.currency) }) : t('wallet.card.noCharges');
}

/** 卡面上的短日期：今年「12/10」，明年「明年 11/25」，再往后带年份 */
function shortDate(d: string, today: string): string {
  const dy = Number(d.slice(0, 4)) - Number(today.slice(0, 4));
  if (dy <= 0) return numericDate(d);
  return dy === 1 ? t('fork.wallet.nextYear', { date: numericDate(d) }) : numericDate(d, { year: true });
}

/** 钱包页卡面：余额账户写余额、下一笔、要充多少；没记余额的写 30 天内要扣多少、最近一笔哪天 */
export function cardFace(state: AppState, m: PaymentMethod, today: string, subs: number): { label: string; value: ReactNode; right: string; rightSub: string } {
  const r = runwayFor(m, state, today);
  if (r) {
    const { next, topUp } = runwayNext(r);
    return {
      label: t('wallet.card.balance'),
      value: <FxAmount plain total={r.partial.current} ccy={m.currency} />,
      right: next
        ? t('fork.wallet.cardNext', { date: shortDate(next.date, today), amount: money(next.amountInMethod, m.currency) })
        : t('wallet.card.noCharges'),
      rightSub: r.incomplete
        ? totalNote(r.partial.current)
        : r.shortfall
          ? topUp != null
            ? t('fork.wallet.topUp', { date: shortDate(r.shortfall.date, today), amount: money(topUp, m.currency) })
            : t('wallet.card.low')
          : t('wallet.card.enough'),
    };
  }
  const { charges, total, end } = methodUpcoming(state, m, today);
  return {
    label: t('fork.wallet.dueBy', { end: cnDateAuto(end, today) }),
    value: <FxAmount total={total} direction={-1} ccy={m.currency} />,
    right: charges.length ? t('fork.wallet.nextDate', { date: cnDateAuto(charges[0].date, today) }) : t('wallet.card.noCharges'),
    rightSub: total.incomplete ? totalNote(total) : m.last4 ? `•••• ${m.last4}` : subs ? t('wallet.card.subs', { count: subs }) : '',
  };
}

/** 设置页：本仓库自加功能的开关 */
export function ForkSettings() {
  const [simple, setSimple] = useSimpleWallet();
  const [net, setNet] = useNetReport();
  return (
    <Group title={t('fork.settings.title')} foot={t('fork.settings.hint')}>
      <Cell label={t('fork.settings.wallet')}>
        <Toggle label={t('fork.settings.wallet')} checked={simple} onChange={setSimple} />
      </Cell>
      <Cell label={t('fork.settings.netReport')}>
        <Toggle label={t('fork.settings.netReport')} checked={net} onChange={setNet} />
      </Cell>
    </Group>
  );
}
