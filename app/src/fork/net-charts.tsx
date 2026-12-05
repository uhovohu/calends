// 本仓库自加：报表顶部真实净支出三张卡使用的面积图与柱状图（支持负值、零轴线、无折线模式与负值柱顶金额）。
// 从上游 charts.tsx 独立出来，避免修改上游图表组件。
import { useRef, type ReactNode as ComponentChildren } from 'react';
import { monthTicks } from '../../../shared/format.ts';
import { GlidePath, niceTicks } from '../components/charts.tsx';
import { useWidth } from '../components/inputs.tsx';
import { tipProps, tipSet } from '../components/overlays.tsx';
import { useSnapshotRender } from '../snapshot-render.tsx';

const TICK_PX = 48;
const tickBudget = (w: number) => Math.min(12, Math.max(2, Math.floor((w || 600) / TICK_PX)));
const VAL_PX = 7;

function XAxis({ labels, months, pos, w, fallback }: { labels: string[]; months?: string[]; pos: (i: number) => number; w: number; fallback: number[] }) {
  const ticks = months ? monthTicks(months, tickBudget(w)) : fallback;
  const half = w ? 24 / w : 0.02;
  return (
    <div className="area-x">
      {ticks.map((i) => {
        const p = pos(i);
        const transform = p < half ? 'none' : p > 1 - half ? 'translateX(-100%)' : undefined;
        return (
          <span key={i} style={{ left: `${p * 100}%`, transform }}>
            {labels[i]}
          </span>
        );
      })}
    </div>
  );
}

/** 支持负值的面积折线图（如收回多于付出时累计净支出为负），其余行为与上游 AreaChart 一致 */
export function NetAreaChart({
  values,
  labels,
  height = 160,
  tip,
  markers,
  months,
  now,
  fmt,
}: {
  values: number[];
  labels: string[];
  height?: number;
  tip: (i: number) => ComponentChildren;
  markers?: number[];
  months?: string[];
  now?: { at: number; value: number };
  fmt?: (v: number) => string;
}) {
  const W = 1000;
  const ticks = fmt ? niceTicks(Math.max(10, ...values) * 1.08, 3).slice(1) : [];
  const max = fmt ? ticks[ticks.length - 1] : Math.max(1, ...values) * 1.12;
  const minVal = Math.min(0, ...values, now && now.at >= 0 ? now.value : 0);
  const min = minVal < 0 ? minVal * 1.08 : 0;
  const span = max - min;
  const grid = fmt ? ticks.map((v) => (v - min) / span) : [0.25, 0.5, 0.75];
  const n = values.length;
  const x = (i: number) => (n === 1 ? W / 2 : (i / (n - 1)) * W);
  const y = (v: number) => ((max - v) / span) * height;
  const baseY = y(0);
  const end = !n || (now && now.at < 0) ? undefined : now ? { at: Math.min(now.at, n - 1), value: now.value } : { at: n - 1, value: values[n - 1] };
  const path = (p: Array<[number, number]>) => p.map(([i, v], k) => `${k ? 'L' : 'M'}${x(i).toFixed(1)},${y(v).toFixed(1)}`).join('');
  const done: Array<[number, number]> = end ? [...values.flatMap((v, i): Array<[number, number]> => (i < end.at ? [[i, v]] : [])), [end.at, end.value]] : [];
  const todo: Array<[number, number]> = [
    ...(end ? [[end.at, end.value] as [number, number]] : []),
    ...values.flatMap((v, i): Array<[number, number]> => (!end || i > end.at ? [[i, v]] : [])),
  ];
  const line = done.length ? path(done) : '';
  const rest = todo.length > 1 ? path(todo) : '';
  const area = end && end.at > 0 ? `${line}L${x(end.at).toFixed(1)},${baseY.toFixed(1)}L0,${baseY.toFixed(1)}Z` : '';
  const step = Math.max(1, Math.ceil(n / 8));
  const [box, w] = useWidth();
  useSnapshotRender(box, () => (
    <NetAreaChart values={values} labels={labels} height={height} tip={tip} markers={markers} months={months} now={now} fmt={fmt} />
  ));
  return (
    <div className="area" ref={box} style={{ height: height + 22 }}>
      <svg viewBox={`0 0 ${W} ${height}`} preserveAspectRatio="none" style={{ height }}>
        <defs>
          <linearGradient id="net-area-fill" x1="0" y1="0" x2="0" y2="1">
            <stop offset="0" stopColor="var(--chart-ink)" stopOpacity="0.28" />
            <stop offset="1" stopColor="var(--chart-ink)" stopOpacity="0" />
          </linearGradient>
        </defs>
        {grid.map((f) => (
          <line
            key={f}
            x1="0"
            x2={W}
            y1={height * (1 - f)}
            y2={height * (1 - f)}
            stroke="var(--sep)"
            strokeWidth="0.5"
            vectorEffect="non-scaling-stroke"
            strokeDasharray="3 4"
          />
        ))}
        {min < 0 && <line x1="0" x2={W} y1={baseY} y2={baseY} stroke="var(--sep)" vectorEffect="non-scaling-stroke" />}
        {area && <GlidePath d={area} fill="url(#net-area-fill)" />}
        {line && <GlidePath d={line} fill="none" stroke="var(--chart-ink)" strokeWidth="2.2" vectorEffect="non-scaling-stroke" strokeLinejoin="round" />}
        {rest && (
          <GlidePath
            d={rest}
            fill="none"
            stroke="var(--label-3)"
            strokeWidth="2.2"
            strokeDasharray="4 5"
            vectorEffect="non-scaling-stroke"
            strokeLinejoin="round"
          />
        )}
      </svg>
      {markers?.map((i) => (
        <i key={i} className="area-mark" style={{ left: `${(x(i) / W) * 100}%`, top: y(values[i]) }} />
      ))}
      {fmt &&
        ticks.map((v) => (
          <span key={v} className="area-y" style={{ top: y(v) }}>
            {fmt(v)}
          </span>
        ))}
      {end && <i className="area-end" style={{ left: `${(x(end.at) / W) * 100}%`, top: y(end.value) }} />}
      <div className="area-hit">
        {values.map((_, i) => (
          <span
            key={i}
            {...tipProps(
              () => tip(i),
              (el) => {
                const point = el.getBoundingClientRect().top + y(values[i]);
                return { top: point, bottom: point };
              },
            )}
          />
        ))}
      </div>
      <XAxis labels={labels} months={months} w={w} pos={(i) => x(i) / W} fallback={labels.flatMap((_, i) => (i % step === 0 || i === n - 1 ? [i] : []))} />
    </div>
  );
}

/** 支持可选折线与负值柱顶金额的柱状图，用于真实净支出卡片的净现金流图 */
export function NetBarLine({
  bars,
  line,
  labels,
  future,
  height = 150,
  tip,
  months,
  fmt,
  onPick,
  showNegVal = false,
}: {
  bars: number[];
  line?: number[];
  labels: string[];
  future: boolean[];
  height?: number;
  tip: (i: number) => ComponentChildren;
  months?: string[];
  fmt?: (v: number, i: number) => string;
  onPick?: (i: number) => void;
  showNegVal?: boolean;
}) {
  const pts = line ?? [];
  const max = Math.max(1, ...bars, ...pts) * 1.08;
  const min = Math.min(0, ...bars, ...pts) * 1.08;
  const span = max - min;
  const pad = fmt ? 18 : 0;
  const y = (v: number) => pad + ((max - v) / span) * (height - pad);
  const n = bars.length;
  const W = 1000;
  const cx = (i: number) => ((i + 0.5) / n) * W;
  const path = pts.length ? pts.map((v, i) => `${i ? 'L' : 'M'}${cx(i).toFixed(1)},${y(v).toFixed(1)}`).join('') : '';
  const [box, w] = useWidth();
  useSnapshotRender(box, () => (
    <NetBarLine bars={bars} line={line} labels={labels} future={future} height={height} tip={tip} months={months} fmt={fmt} showNegVal={showNegVal} />
  ));
  const armed = useRef(-1);
  const ready = useRef(false);
  const press = (i: number, pointer: string) => {
    ready.current = pointer === 'mouse' || armed.current === i;
    armed.current = pointer === 'mouse' ? -1 : i;
  };
  const pick = (i: number, detail: number) => {
    const go = detail === 0 || ready.current;
    ready.current = false;
    if (!go) return;
    armed.current = -1;
    tipSet?.(null);
    onPick?.(i);
  };
  const markTop = (i: number, col: HTMLElement) => {
    const c = col.getBoundingClientRect();
    return { top: c.top + Math.min(y(Math.max(0, bars[i])), y(pts[i] ?? bars[i])), bottom: c.bottom };
  };
  const slide = (e: { pointerType: string; clientX: number; currentTarget: HTMLElement }) => {
    if (e.pointerType === 'mouse' || !n) return;
    const r = e.currentTarget.getBoundingClientRect();
    const i = Math.min(n - 1, Math.max(0, Math.floor(((e.clientX - r.left) / r.width) * n)));
    const col = e.currentTarget.children[i] as HTMLElement;
    const c = col.getBoundingClientRect();
    tipSet?.({ x: c.left + c.width / 2, ...markTop(i, col), html: tip(i) });
    if (armed.current !== i) ready.current = false;
    armed.current = i;
  };
  const Col = onPick ? 'button' : 'div';
  const step = Math.max(1, Math.ceil(n / Math.min(12, Math.max(2, Math.floor(w / 44) || 12))));
  const vals = fmt ? bars.map((v, i) => (v >= 0.5 || (showNegVal && v <= -0.5) ? fmt(v, i) : '')) : [];
  const fits = !!w && vals.every((s) => s.length * VAL_PX + 6 <= w / n);
  const top = bars.indexOf(Math.max(...bars));
  const shown = (i: number) => !!vals[i] && (fits || i === top);
  return (
    <div className="barline" ref={box} style={{ height: height + 22 }}>
      <div className="bl-bars" style={{ height }} onPointerMove={slide}>
        {bars.map((v, i) => (
          <Col
            key={i}
            className={`bl-col ${future[i] ? 'future' : ''}`}
            style={{ position: 'relative' }}
            {...tipProps(
              () => tip(i),
              (el) => markTop(i, el),
            )}
            {...(onPick
              ? {
                  type: 'button' as const,
                  'aria-label': labels[i],
                  onPointerDown: (e: { pointerType: string }) => press(i, e.pointerType),
                  onClick: (e: { detail: number }) => pick(i, e.detail),
                }
              : {})}
          >
            <i className={v < 0 ? 'neg' : undefined} style={{ position: 'absolute', top: y(Math.max(0, v)), height: (Math.abs(v) / span) * (height - pad) }} />
            {shown(i) && (
              <span className="bl-val" style={{ top: Math.min(y(Math.max(0, v)), y(pts[i] ?? v)) - 3 }}>
                {vals[i]}
              </span>
            )}
          </Col>
        ))}
      </div>
      {(min < 0 || path) && (
        <svg viewBox={`0 0 ${W} ${height}`} preserveAspectRatio="none" style={{ height }} className="bl-line">
          {min < 0 && <line x1="0" x2={W} y1={y(0)} y2={y(0)} stroke="var(--sep)" vectorEffect="non-scaling-stroke" />}
          {path && (
            <GlidePath
              d={path}
              fill="none"
              stroke="var(--label-3)"
              strokeWidth="1"
              strokeDasharray="3 3"
              vectorEffect="non-scaling-stroke"
              strokeLinejoin="round"
            />
          )}
        </svg>
      )}
      <XAxis labels={labels} months={months} w={w} pos={(i) => cx(i) / W} fallback={labels.flatMap((_, i) => (i % step === 0 ? [i] : []))} />
    </div>
  );
}
