/**
 * Plain-SVG charts (no chart library: keeps the bundle small and the CSP strict). Colours come from
 * CSS classes in styles.css; sizes are SVG attributes, never inline styles.
 */

export type Bar = { key: string; label: string; value: number; valueLabel?: string; tone?: string };

const BAR_W = 640;
const LABEL_W = 190;
const VALUE_W = 110;
const ROW_H = 30;
const BAR_H = 18;

const clip = (s: string, n: number) => (s.length > n ? `${s.slice(0, n - 1)}…` : s);

/** Horizontal bars, one row per item, value printed at the end of each row. */
export function BarChart({ bars, title }: { bars: Bar[]; title: string }) {
  const max = Math.max(1, ...bars.map((b) => b.value));
  const track = BAR_W - LABEL_W - VALUE_W;
  const h = bars.length * ROW_H + 4;
  return (
    <svg className="chart" viewBox={`0 0 ${BAR_W} ${h}`} role="img" aria-label={title} preserveAspectRatio="xMinYMin meet">
      <title>{title}</title>
      {bars.map((b, i) => {
        const y = i * ROW_H + 4;
        const w = b.value > 0 ? Math.max(2, (b.value / max) * track) : 0;
        return (
          <g key={b.key}>
            <title>{`${b.label}: ${b.valueLabel ?? b.value}`}</title>
            <text className="chart-label" x={LABEL_W - 8} y={y + BAR_H / 2} textAnchor="end" dominantBaseline="middle">
              {clip(b.label, 24)}
            </text>
            <rect className="chart-track" x={LABEL_W} y={y} width={track} height={BAR_H} rx={3} />
            <rect className={`chart-bar ${b.tone ? `tone-${b.tone}` : ''}`} x={LABEL_W} y={y} width={w} height={BAR_H} rx={3} />
            <text className="chart-value" x={LABEL_W + track + 8} y={y + BAR_H / 2} dominantBaseline="middle">
              {b.valueLabel ?? b.value.toLocaleString('th-TH')}
            </text>
          </g>
        );
      })}
    </svg>
  );
}

export type Series = { key: string; label: string; tone: string; values: number[] };

const LW = 640;
const LH = 200;
const PAD = { l: 48, r: 12, t: 10, b: 26 };

/** Line chart over shared x points (time buckets); x labels at start, middle and end. */
export function LineChart({ series, xLabels, title, unit = '' }: { series: Series[]; xLabels: string[]; title: string; unit?: string }) {
  const n = xLabels.length;
  const max = Math.max(1, ...series.flatMap((s) => s.values));
  const iw = LW - PAD.l - PAD.r;
  const ih = LH - PAD.t - PAD.b;
  const x = (i: number) => PAD.l + (n <= 1 ? iw / 2 : (i / (n - 1)) * iw);
  const y = (v: number) => PAD.t + ih - (v / max) * ih;
  const ticks = n === 0 ? [] : [...new Set([0, Math.floor((n - 1) / 2), n - 1])];
  return (
    <figure className="linechart">
      <svg className="chart" viewBox={`0 0 ${LW} ${LH}`} role="img" aria-label={title} preserveAspectRatio="xMinYMin meet">
        <title>{title}</title>
        <line className="chart-axis" x1={PAD.l} y1={PAD.t + ih} x2={PAD.l + iw} y2={PAD.t + ih} />
        <line className="chart-grid" x1={PAD.l} y1={PAD.t} x2={PAD.l + iw} y2={PAD.t} />
        <text className="chart-value" x={PAD.l - 6} y={PAD.t} textAnchor="end" dominantBaseline="middle">
          {`${max.toLocaleString('th-TH')}${unit}`}
        </text>
        <text className="chart-value" x={PAD.l - 6} y={PAD.t + ih} textAnchor="end" dominantBaseline="middle">
          0
        </text>
        {ticks.map((i) => (
          <text key={i} className="chart-value" x={x(i)} y={LH - 6} textAnchor={i === 0 ? 'start' : i === n - 1 ? 'end' : 'middle'}>
            {xLabels[i]}
          </text>
        ))}
        {series.map((s) => (
          <polyline
            key={s.key}
            className={`chart-line tone-${s.tone}`}
            points={s.values.map((v, i) => `${x(i).toFixed(1)},${y(v).toFixed(1)}`).join(' ')}
          />
        ))}
      </svg>
      <figcaption className="legend">
        {series.map((s) => (
          <span key={s.key} className="legend-item">
            <span className={`swatch tone-${s.tone}`} aria-hidden="true" />
            {s.label}
          </span>
        ))}
      </figcaption>
    </figure>
  );
}
