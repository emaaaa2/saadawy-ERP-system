import { useMemo, useRef, useState } from 'react';

/**
 * One-series column chart (dataviz rules): bars ≤ 24px with a 4px rounded data end and a square baseline,
 * 2px gap between touching bars, hairline recessive grid, clean y ticks, hover tooltip with a hit target
 * wider than the bar, no legend (the title names the series). Colour: brand gold, validated ≥ 3:1 on both surfaces.
 */
export function ColumnChart({
  data,
  format,
  formatX,
  height = 220,
  label,
}: {
  data: { x: string; y: number }[];
  format: (v: number) => string;
  formatX?: (x: string) => string;
  height?: number;
  label: string;
}) {
  const ref = useRef<HTMLDivElement>(null);
  const [hover, setHover] = useState<number | null>(null);
  const width = 720;
  const pad = { top: 12, right: 8, bottom: 28, left: 56 };
  const plotW = width - pad.left - pad.right;
  const plotH = height - pad.top - pad.bottom;

  const ticks = useMemo(() => {
    const max = Math.max(0, ...data.map((d) => d.y));
    if (max <= 0) return [0, 1];
    const raw = max / 4;
    const mag = 10 ** Math.floor(Math.log10(raw));
    const step = [1, 2, 2.5, 5, 10].map((s) => s * mag).find((s) => s >= raw)!;
    return Array.from({ length: Math.ceil(max / step) + 1 }, (_, n) => n * step);
  }, [data]);
  const top = ticks[ticks.length - 1]!;
  const y = (v: number) => pad.top + plotH - (Math.max(0, v) / top) * plotH;
  const slot = plotW / Math.max(1, data.length);
  const barW = Math.max(2, Math.min(24, slot - 2));
  const compact = (v: number) => (top >= 10000 ? `${Math.round(v / 1000)}K` : String(v));
  const labelEvery = Math.ceil(data.length / 10);

  return (
    <div ref={ref} className="relative" dir="ltr">
      <svg viewBox={`0 0 ${width} ${height}`} className="h-auto w-full" role="img" aria-label={label}>
        {ticks.map((t) => (
          <g key={t}>
            <line x1={pad.left} x2={width - pad.right} y1={y(t)} y2={y(t)} stroke="currentColor" className="text-stone-200" strokeWidth={1} />
            <text x={pad.left - 8} y={y(t)} dy="0.32em" textAnchor="end" className="fill-stone-500 text-[11px] tabular-nums">
              {compact(t)}
            </text>
          </g>
        ))}
        {data.map((d, n) => {
          const cx = pad.left + slot * n + slot / 2;
          const h = Math.max(0, y(0) - y(d.y));
          const r = Math.min(4, h / 2, barW / 2);
          const x0 = cx - barW / 2;
          const y0 = y(0) - h;
          // Rounded top, square baseline.
          const path = h <= 0 ? '' : `M${x0},${y(0)} V${y0 + r} Q${x0},${y0} ${x0 + r},${y0} H${x0 + barW - r} Q${x0 + barW},${y0} ${x0 + barW},${y0 + r} V${y(0)} Z`;
          return (
            <g key={d.x}>
              {path && <path d={path} className={hover === n ? 'fill-olive dark:fill-champagne' : 'fill-gold'} />}
              {n % labelEvery === 0 && (
                <text x={cx} y={height - 8} textAnchor="middle" className="fill-stone-500 text-[11px]">
                  {formatX ? formatX(d.x) : d.x}
                </text>
              )}
              <rect
                x={pad.left + slot * n}
                y={pad.top}
                width={slot}
                height={plotH}
                fill="transparent"
                onMouseEnter={() => setHover(n)}
                onMouseLeave={() => setHover(null)}
                onFocus={() => setHover(n)}
                onBlur={() => setHover(null)}
                tabIndex={0}
                aria-label={`${formatX ? formatX(d.x) : d.x}: ${format(d.y)}`}
                className="outline-none"
              />
            </g>
          );
        })}
        <line x1={pad.left} x2={width - pad.right} y1={y(0)} y2={y(0)} stroke="currentColor" className="text-stone-300" strokeWidth={1} />
      </svg>
      {hover !== null && data[hover] && (
        <div
          role="tooltip"
          className="pointer-events-none absolute z-10 -translate-x-1/2 -translate-y-full rounded-md border border-stone-200 bg-surface px-2.5 py-1.5 text-xs shadow-md"
          style={{ left: `${((pad.left + slot * hover + slot / 2) / width) * 100}%`, top: `${(y(data[hover].y) / height) * 100}%` }}
        >
          <div className="text-stone-500">{formatX ? formatX(data[hover].x) : data[hover].x}</div>
          <div className="font-semibold tabular-nums text-ink">{format(data[hover].y)}</div>
        </div>
      )}
    </div>
  );
}
