// 本仓库自加的钱包显示：不按月平均，只说真要扣的钱。
// 原版逻辑不动，由设置里的开关切换；开着用这里，关掉回到原版。单独成文件，合并上游时不冲突。
import { useSyncExternalStore, type ReactNode } from 'react';
import './fork.css';
import { addDays, addMonths, chargeMethodId, diffDays, convert, runwayFor, type Charge, type Runway } from '../../../shared/billing.ts';
import { amountTotal, formatTotal, sumTotals, totalNote, type FxTotal } from '../../../shared/fx-total.ts';
import { money } from '../../../shared/format.ts';
import { t } from '../../../shared/i18n.ts';
import type { Prefs } from '../../../shared/prefs.ts';
import type { AppState, PaymentMethod } from '../../../shared/types.ts';
import { FxAmount } from '../components/FxAmount.tsx';
import { Toggle } from '../components/inputs.tsx';
import { Cell, Group } from '../components/ui.tsx';
import { allCharges } from '../derive.ts';
import { storageKey } from '../base.ts';
import { api, run, useStore, write } from '../store.ts';

// 开关存在本机浏览器：不进上游的同步配置清单（那份清单还决定 MCP 接口说明），合并上游时不冲突；换设备默认是开
const ICON_RADIUS_KEY = 'icon-radius';
const CARPOOL_NO_7D_PREF = 'fork:carpool-no-7d';
const listeners = new Set<() => void>();

function readSwitch(name: string): boolean {
  try {
    return localStorage.getItem(storageKey(`fork:${name}`)) !== 'off';
  } catch {
    return true;
  }
}

/** 订阅图标统一圆角通过 <html> 上的 class 生效；模块加载与切换开关时立即同步，避免首屏闪烁 */
function syncIconRadius(on = readSwitch(ICON_RADIUS_KEY)) {
  if (typeof document !== 'undefined') document.documentElement.classList.toggle('fork-icon-radius', on);
}
syncIconRadius();

function useSwitch(name: string): [boolean, (on: boolean) => void] {
  const key = storageKey(`fork:${name}`);
  const read = () => readSwitch(name);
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
    if (name === ICON_RADIUS_KEY) syncIconRadius(v);
    listeners.forEach((fn) => fn());
  };
  return [on, set];
}

/** 自加处统一的日期写法：今年「12/10」，不是今年的带上年份「2027/1/10」，不补 0 */
const shortDate = (d: string, today: string) => {
  const [y, m, day] = d.split('-').map(Number);
  return y === Number(today.slice(0, 4)) ? `${m}/${day}` : `${y}/${m}/${day}`;
};

/** 报表顶部的真实净支出三张卡开没开；默认开 */
export const useNetReport = () => useSwitch('report-net');

/** 钱包按真实扣款显示开没开；默认开 */
export const useSimpleWallet = () => useSwitch('wallet-simple');

/** 订阅图标统一圆角开没开；默认开 */
export const useIconRadius = () => useSwitch(ICON_RADIUS_KEY);

/** 域名上传图标铺满显示开没开；默认开 */
export const useDomainIconFill = () => useSwitch('domain-icon-fill');

/** 合租提醒只在前 3 天和当天（存在服务端 prefs，Worker 定时任务可读，不改上游 PREF_KEYS 与 MCP 清单）；默认开 */
export function useCarpoolNo7d(): [boolean, (on: boolean) => void] {
  const { state } = useStore();
  const on = state?.prefs?.[CARPOOL_NO_7D_PREF] !== 'off';
  const set = (v: boolean) => {
    if (!state || state.readonly) return;
    void run(() =>
      write(
        (s) => {
          const prefs = { ...s.prefs };
          if (v) delete prefs[CARPOOL_NO_7D_PREF];
          else prefs[CARPOOL_NO_7D_PREF] = 'off';
          return { ...s, prefs };
        },
        () => api<Prefs>('/api/prefs', { method: 'PATCH', body: JSON.stringify({ [CARPOOL_NO_7D_PREF]: v ? null : 'off' }) }),
        (s, prefs) => {
          const next = { ...s.prefs };
          if (prefs[CARPOOL_NO_7D_PREF] == null) delete next[CARPOOL_NO_7D_PREF];
          else next[CARPOOL_NO_7D_PREF] = prefs[CARPOOL_NO_7D_PREF];
          return { ...s, prefs: next };
        },
      ),
    );
  };
  return [on, set];
}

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
    if (!charges.length) return t('fork.wallet.noUpcoming', { end: shortDate(end, today) });
    return t('fork.wallet.upcoming', {
      end: shortDate(end, today),
      amount: formatTotal(total, m.currency, { compact: true }),
      date: shortDate(charges[0].date, today),
    });
  }
  const balance = formatTotal(r.partial.current, m.currency, { compact: true });
  if (r.incomplete) return t('fork.wallet.balance', { amount: balance, status: totalNote(r.partial.current) });
  if (!r.shortfall) return t('fork.wallet.balance', { amount: balance, status: t('overview.wallet.enough') });
  const amount = money(runwayNext(r).topUp ?? NaN, m.currency);
  const date = shortDate(r.shortfall.date, today);
  return t('fork.wallet.balance', {
    amount: balance,
    status: r.coveredCharges ? t('fork.wallet.covered', { count: r.coveredCharges, date, amount }) : t('fork.wallet.mustTopUp', { date, amount }),
  });
}

/** 钱包详情里余额下面那行：下一笔扣款 */
export function nextLine(r: Runway, m: PaymentMethod, today: string): string {
  const { next } = runwayNext(r);
  return next ? t('fork.wallet.next', { date: shortDate(next.date, today), amount: money(next.amountInMethod, m.currency) }) : t('wallet.card.noCharges');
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
    label: t('fork.wallet.dueBy', { end: shortDate(end, today) }),
    value: <FxAmount total={total} direction={-1} ccy={m.currency} />,
    right: charges.length ? t('fork.wallet.nextDate', { date: shortDate(charges[0].date, today) }) : t('wallet.card.noCharges'),
    rightSub: total.incomplete ? totalNote(total) : m.last4 ? `•••• ${m.last4}` : subs ? t('wallet.card.subs', { count: subs }) : '',
  };
}

/** 设置页：本仓库自加功能的开关 */
export function ForkSettings() {
  const [simple, setSimple] = useSimpleWallet();
  const [net, setNet] = useNetReport();
  const [iconRadius, setIconRadius] = useIconRadius();
  const [domainIconFill, setDomainIconFill] = useDomainIconFill();
  const [carpoolNo7d, setCarpoolNo7d] = useCarpoolNo7d();
  return (
    <Group title={t('fork.settings.title')} foot={t('fork.settings.hint')}>
      <Cell label={t('fork.settings.wallet')}>
        <Toggle label={t('fork.settings.wallet')} checked={simple} onChange={setSimple} />
      </Cell>
      <Cell label={t('fork.settings.netReport')}>
        <Toggle label={t('fork.settings.netReport')} checked={net} onChange={setNet} />
      </Cell>
      <Cell label={t('fork.settings.iconRadius')}>
        <Toggle label={t('fork.settings.iconRadius')} checked={iconRadius} onChange={setIconRadius} />
      </Cell>
      <Cell label={t('fork.settings.domainIconFill')}>
        <Toggle label={t('fork.settings.domainIconFill')} checked={domainIconFill} onChange={setDomainIconFill} />
      </Cell>
      <Cell label={t('fork.settings.carpoolNo7d')}>
        <Toggle label={t('fork.settings.carpoolNo7d')} checked={carpoolNo7d} onChange={setCarpoolNo7d} />
      </Cell>
    </Group>
  );
}
