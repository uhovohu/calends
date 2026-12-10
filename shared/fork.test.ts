import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { transformSync } from 'oxc-transform-react';
import { buildDaily } from '../worker/notify.ts';
import { FALLBACK_FX } from './billing.ts';
import { moneyTick, monthTicks } from './format.ts';
import { flatten, setLocale } from './i18n.ts';
import { isDataIcon, isImageIcon, registrarIcon } from './icon.ts';
import { mergePrefs, PREF_KEYS } from './prefs.ts';
import { DEFAULT_SETTINGS, type AppState } from './types.ts';

const messages = {};
for (const ns of ['core', 'common', 'notify']) flatten(ns, JSON.parse(readFileSync(new URL(`./locales/en/${ns}.json`, import.meta.url), 'utf8')), messages);
setLocale('en', [messages]);

interface Node {
  type: unknown;
  props: Record<string, unknown>;
  children: unknown[];
}

function flattenNodes(root: unknown, out: Node[] = []): Node[] {
  if (Array.isArray(root)) {
    for (const x of root) flattenNodes(x, out);
  } else if (root && typeof root === 'object' && 'type' in root) {
    const n = root as Node;
    out.push(n);
    for (const c of n.children) flattenNodes(c, out);
  }
  return out;
}

function compileComponent(relPath: string, exportNames: string, deps: Record<string, unknown>) {
  const source = readFileSync(new URL(relPath, import.meta.url), 'utf8')
    .replace(/^import[\s\S]*?;\n/gm, '')
    .replace(/^export /gm, '');
  const result = transformSync(relPath, source, { lang: 'tsx', jsx: { runtime: 'classic' }, reactCompiler: false });
  assert.equal(result.fatal, false);
  const allDeps: Record<string, unknown> = {
    React: {
      Fragment: 'Fragment',
      createElement: (type: unknown, props: Record<string, unknown> | null, ...children: unknown[]) => ({
        type,
        props: props ?? {},
        children: children.flat(Infinity),
      }),
    },
    useRef: (v: unknown) => ({ current: v }),
    useState: (v: unknown) => [v, () => {}],
    ...deps,
  };
  const fn = new Function(...Object.keys(allDeps), `${result.code}\nreturn { ${exportNames} };`) as (
    ...a: unknown[]
  ) => Record<string, (p: unknown) => unknown>;
  return fn(...Object.values(allDeps));
}

function niceTicks(max: number, count = 4): number[] {
  if (max <= 0) return [0];
  const raw = max / count;
  const mag = Math.pow(10, Math.floor(Math.log10(raw)));
  const step = [1, 2, 2.5, 5, 10].map((m) => m * mag).find((s) => s >= raw)!;
  const ticks: number[] = [];
  for (let v = 0; v <= max + step * 0.001; v += step) ticks.push(v);
  return ticks;
}

test('fork net-charts: NetBarLine supports optional line & negative bars; NetAreaChart supports negative zero-axis', () => {
  const { NetBarLine, NetAreaChart } = compileComponent('../app/src/fork/net-charts.tsx', 'NetBarLine, NetAreaChart', {
    monthTicks,
    GlidePath: 'path',
    niceTicks,
    useWidth: () => [{ current: null }, 600],
    tipProps: () => ({}),
    tipSet: null,
    useSnapshotRender: () => {},
  });
  const vals = (nodes: Node[]) => nodes.filter((n) => n.props.className === 'bl-val').map((n) => n.children.join(''));
  const hasLine = (nodes: Node[]) => nodes.some((n) => n.props.strokeDasharray === '3 3');
  const fmt = (v: number) => moneyTick(v, 'USD');

  // 不传 line（真实净支出卡）：不画折线路径；出现负值柱时保留零轴线，showNegVal 标出负值柱顶金额
  const noLinePos = flattenNodes(NetBarLine({ bars: [100, 200], labels: ['1月', '2月'], future: [false, false], tip: () => '' }));
  assert.equal(hasLine(noLinePos), false);

  const noLineNeg = flattenNodes(NetBarLine({ bars: [100, -50], labels: ['1月', '2月'], future: [false, false], tip: () => '', showNegVal: true, fmt }));
  assert.equal(hasLine(noLineNeg), false);
  assert.equal(
    noLineNeg.some((n) => n.type === 'line'),
    true,
  );
  assert.deepEqual(vals(noLineNeg), ['$100', '−$50']);

  // 传了 line 照常画虚线
  const withLine = flattenNodes(NetBarLine({ bars: [100, 200], line: [120, 120], labels: ['1月', '2月'], future: [false, false], tip: () => '' }));
  assert.equal(hasLine(withLine), true);

  // NetAreaChart 出现负值时画出实线零轴
  const negArea = flattenNodes(NetAreaChart({ values: [-40, 20, 80], labels: ['1月', '2月', '3月'], tip: () => '', fmt }));
  assert.equal(
    negArea.some((n) => n.type === 'line' && n.props.stroke === 'var(--sep)' && !n.props.strokeDasharray),
    true,
  );
  const posArea = flattenNodes(NetAreaChart({ values: [10, 20, 80], labels: ['1月', '2月', '3月'], tip: () => '', fmt }));
  assert.equal(
    posArea.some((n) => n.type === 'line' && n.props.stroke === 'var(--sep)' && !n.props.strokeDasharray),
    false,
  );
});

test('fork carpool reminder switch: default skips 7-day lead, off restores upstream 7-day lead, stored in prefs without touching PREF_KEYS', () => {
  assert.equal((PREF_KEYS as readonly string[]).includes('fork:carpool-no-7d'), false);
  const offPrefs = mergePrefs({}, { 'fork:carpool-no-7d': 'off' });
  assert.equal(offPrefs['fork:carpool-no-7d'], 'off');
  const clearedPrefs = mergePrefs(offPrefs, { 'fork:carpool-no-7d': null });
  assert.equal('fork:carpool-no-7d' in clearedPrefs, false);

  const makeState = (prefs?: AppState['prefs']): AppState => ({
    subscriptions: [
      {
        id: 'carpool-1',
        name: 'Fictional Family Plan',
        category: 'Tools',
        tags: [],
        price: 100,
        currency: 'CNY',
        cycle: { unit: 'month', every: 1 },
        start: '2026-01-10',
        status: 'active',
        remindDays: -1,
        share: {
          role: 'owner',
          seats: 4,
          since: '2026-01-10',
          members: [
            {
              id: 'm1',
              name: 'Alice',
              share: 25,
              joined: '2026-01-10',
              receipts: [{ id: 'r1', date: '2026-01-10', amount: 25, currency: 'CNY', periods: ['2026-01-10'] }],
            },
          ],
        },
      },
    ],
    methods: [],
    settings: { ...DEFAULT_SETTINGS, collectCurrency: 'CNY', monthlyDigest: false },
    fx: FALLBACK_FX,
    ...(prefs ? { prefs } : {}),
  });

  // 下一期应付日为 2026-02-10；提前 7 天是 2026-02-03，提前 3 天是 2026-02-07，当天 2026-02-10，逾期 7 天 2026-02-17
  const hasAlice = (st: AppState, day: string) => JSON.stringify(buildDaily(st, day) ?? null).includes('Alice');

  // 默认开启（prefs 缺省或无该键）：不发前 7 天，发前 3 天、当天、逾期 7 天
  const defaultState = makeState();
  assert.equal(hasAlice(defaultState, '2026-02-03'), false);
  assert.equal(hasAlice(defaultState, '2026-02-07'), true);
  assert.equal(hasAlice(defaultState, '2026-02-10'), true);
  assert.equal(hasAlice(defaultState, '2026-02-17'), true);

  // 开关关掉（fork:carpool-no-7d = 'off'）：恢复上游行为，前 7 天照常发提醒
  const upstreamState = makeState(offPrefs);
  assert.equal(hasAlice(upstreamState, '2026-02-03'), true);
  assert.equal(hasAlice(upstreamState, '2026-02-07'), true);
  assert.equal(hasAlice(upstreamState, '2026-02-10'), true);
  assert.equal(hasAlice(upstreamState, '2026-02-17'), true);
});

test('fork domain icon fill switch: uploaded data icon fills when on, falls back to registrar icon when off', () => {
  const renderIcon = (domainIconFill: boolean, sub: { name: string; category: string; icon?: string; url?: string }) => {
    const { SubIcon } = compileComponent('../app/src/components/marks.tsx', 'SubIcon', {
      isDataIcon,
      isImageIcon,
      registrarIcon,
      useDomainIconFill: () => [domainIconFill, () => {}],
      base: (p: string) => p,
      FLAGS: new Set<string>(),
      bankOf: () => undefined,
      BRANDS: [],
      brandOf: () => undefined,
      catColor: () => '#000',
      catIcon: () => 'globe',
      faviconOf: () => undefined,
      isDomainCat: (c: string) => c === '域名',
      KIND_BG: {},
      paletteColor: () => '#000',
      methodLogo: () => undefined,
      methodRegion: () => undefined,
      NETWORKS: {},
      CatGlyph: 'CatGlyph',
      t: (k: string) => k,
      Icon: 'Icon',
      regionLabel: (c: string) => c,
    });
    // SubIcon 内部调用 SubIconBase；把返回的 SubIconBase 再展开一层拿到 DOM 节点
    const root = SubIcon({ sub, size: 40 }) as Node;
    const expanded = typeof root.type === 'function' ? (root.type as (p: unknown) => unknown)(root.props) : root;
    return flattenNodes(expanded);
  };

  const dataUri = 'data:image/png;base64,iVBORw0KGgo=';
  const domainUploaded = { name: 'example.com', category: '域名', icon: dataUri };
  const onNodes = renderIcon(true, domainUploaded);
  assert.equal(onNodes[0].props.className, 'ico app');
  assert.equal(onNodes.find((n) => n.type === 'img')?.props.src, dataUri);

  const offNodes = renderIcon(false, domainUploaded);
  assert.equal(offNodes[0].props.className, 'ico domain');
  assert.equal(offNodes.find((n) => n.type === 'img')?.props.src, dataUri);

  // 未上传内嵌图片的域名，开关开着也仍走注册商图标
  const domainRegistrar = { name: 'example.com', category: '域名', icon: '/brands/cloudflare.svg' };
  const regNodes = renderIcon(true, domainRegistrar);
  assert.equal(regNodes[0].props.className, 'ico domain');
});

test('fork icon radius CSS scopes 22.5% border-radius to html.fork-icon-radius', () => {
  const forkCss = readFileSync(new URL('../app/src/fork/fork.css', import.meta.url), 'utf8');
  assert.match(forkCss, /html\.fork-icon-radius \.rc-row \.ico[\s\S]*border-radius:\s*calc\(var\(--s\)\s*\*\s*0\.225\)/);
  assert.match(forkCss, /html\.fork-icon-radius \.dt-head > \.ico/);
  assert.match(forkCss, /html\.fork-icon-radius \.pubs-chip \.ico/);
});
