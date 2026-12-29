import { type PointerEvent, useCallback, useEffect, useRef, useState } from "react";
import { ApiError, api, type RangeKey } from "./api";
import { Segmented } from "./ui/controls";

// Grafik garis SVG buatan sendiri (tanpa library). Warna garis dari CSS (.data-*), tanpa atribut
// style (CSP). Crosshair mengikuti pointer; untuk keyboard dan pembaca layar ada <input type="range">
// tersembunyi (panah kiri/kanan memilih titik). Angka tampil di baris baca di atas grafik.

export type Tone = "cpu" | "ram" | "swap" | "disk" | "time";

export type ChartSeries = {
  key: string;
  label: string;
  /** What is measured. The same measure has the same colour on every page. */
  tone: Tone;
  values: (number | null)[];
};

type ChartProps = {
  /** Nama grafik untuk pembaca layar dan judul tabel. */
  label: string;
  times: number[];
  series: ChartSeries[];
  /** Jarak antartitik (ms): celah lebih dari 1,5× = garis diputus (panel mati/belum mencatat). */
  step: number;
  from: number;
  to: number;
  yMax: number;
  yTicks: number[];
  format: (value: number) => string;
  limit?: { value: number; label: string };
  height?: number;
  stale?: boolean;
};

const MARGIN = { top: 12, right: 16, bottom: 24, left: 52 };
const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;
const TICK_INTERVALS = [15 * MINUTE, 30 * MINUTE, HOUR, 3 * HOUR, 6 * HOUR, 12 * HOUR, DAY];

function useWidth() {
  const ref = useRef<HTMLDivElement>(null);
  const [width, setWidth] = useState(0);
  useEffect(() => {
    const element = ref.current;
    if (!element) return;
    setWidth(element.clientWidth);
    const observer = new ResizeObserver((entries) => {
      const entry = entries[0];
      if (entry) setWidth(Math.floor(entry.contentRect.width));
    });
    observer.observe(element);
    return () => observer.disconnect();
  }, []);
  return [ref, width] as const;
}

export function timeText(t: number, span: number): string {
  const date = new Date(t);
  if (span <= 26 * HOUR)
    return date.toLocaleTimeString("id-ID", { hour: "2-digit", minute: "2-digit" });
  return date.toLocaleDateString("id-ID", { weekday: "short", day: "numeric" });
}

function fullTimeText(t: number): string {
  return new Date(t).toLocaleString("id-ID", {
    weekday: "short",
    day: "numeric",
    month: "short",
    hour: "2-digit",
    minute: "2-digit",
  });
}

/** Tanda sumbu X di kelipatan waktu lokal yang rapi (maks. ±6 tanda). */
function timeTicks(from: number, to: number): number[] {
  const span = to - from;
  const interval = TICK_INTERVALS.find((i) => span / i <= 6) ?? DAY;
  const offset = -new Date(from).getTimezoneOffset() * MINUTE;
  const ticks: number[] = [];
  for (let t = Math.ceil((from + offset) / interval) * interval - offset; t <= to; t += interval)
    ticks.push(t);
  return ticks;
}

function nearestIndex(times: number[], t: number): number | null {
  if (times.length === 0) return null;
  let best = 0;
  for (let i = 1; i < times.length; i += 1)
    if (Math.abs((times[i] ?? 0) - t) < Math.abs((times[best] ?? 0) - t)) best = i;
  return best;
}

export function LineChart(props: ChartProps) {
  const { times, series, step, from, to, yMax, yTicks, format } = props;
  const height = props.height ?? 180;
  const [containerRef, measured] = useWidth();
  const width = measured > 0 ? measured : 600;
  const [hover, setHover] = useState<number | null>(null);
  const [showTable, setShowTable] = useState(false);

  const plotWidth = width - MARGIN.left - MARGIN.right;
  const plotHeight = height - MARGIN.top - MARGIN.bottom;
  const span = Math.max(to - from, 1);
  const x = (t: number) => MARGIN.left + ((t - from) / span) * plotWidth;
  const y = (v: number) =>
    MARGIN.top + plotHeight - (Math.min(Math.max(v, 0), yMax) / (yMax || 1)) * plotHeight;

  const path = (values: (number | null)[]) => {
    let d = "";
    let previous: number | null = null;
    values.forEach((value, i) => {
      const t = times[i];
      if (value === null || t === undefined) {
        previous = null;
        return;
      }
      const command = previous !== null && t - previous <= step * 1.5 ? "L" : "M";
      d += `${command}${x(t).toFixed(1)},${y(value).toFixed(1)}`;
      previous = t;
    });
    return d;
  };

  const lastIndex = (() => {
    for (let i = times.length - 1; i >= 0; i -= 1)
      if (series.some((s) => s.values[i] !== null && s.values[i] !== undefined)) return i;
    return null;
  })();
  const shown = hover ?? lastIndex;

  const onPointerMove = useCallback(
    (event: PointerEvent<SVGSVGElement>) => {
      const rect = event.currentTarget.getBoundingClientRect();
      const t = from + ((event.clientX - rect.left - MARGIN.left) / plotWidth) * span;
      setHover(nearestIndex(times, t));
    },
    [from, plotWidth, span, times],
  );

  /** Teks yang dibacakan pembaca layar untuk satu titik. */
  const pointText = (i: number) => {
    const t = times[i];
    const values = series.map((s) => {
      const value = s.values[i];
      return `${s.label} ${value === null || value === undefined ? "tidak ada data" : format(value)}`;
    });
    return [t === undefined ? "-" : fullTimeText(t), ...values].join(", ");
  };

  if (times.length === 0) {
    return (
      <p className="chart-empty">Belum ada data untuk rentang ini. Panel mencatat setiap menit.</p>
    );
  }

  const shownTime = shown === null ? null : times[shown];

  return (
    <div className={props.stale ? "chart stale" : "chart"}>
      <p className="readout">
        <span className="dim">
          {shownTime === undefined || shownTime === null
            ? "-"
            : `${hover === null ? "Terakhir · " : ""}${fullTimeText(shownTime)}`}
        </span>
        {series.map((s) => {
          const value = shown === null ? null : (s.values[shown] ?? null);
          return (
            <span key={s.key} className="readout-item">
              <span className={`swatch data-${s.tone}`} aria-hidden="true" />
              <strong>{value === null ? "-" : format(value)}</strong>
              <span className="dim">{s.label}</span>
            </span>
          );
        })}
      </p>
      <div ref={containerRef} className="chart-plot">
        <svg
          width={width}
          height={height}
          aria-hidden="true"
          onPointerMove={onPointerMove}
          onPointerLeave={() => setHover(null)}
        >
          {yTicks.map((tick) => (
            <g key={`y${tick}`}>
              <line
                className="gridline"
                x1={MARGIN.left}
                x2={width - MARGIN.right}
                y1={y(tick)}
                y2={y(tick)}
              />
              <text className="axis-label" x={MARGIN.left - 8} y={y(tick) + 4} textAnchor="end">
                {format(tick)}
              </text>
            </g>
          ))}
          {timeTicks(from, to).map((tick) => (
            <text
              key={`x${tick}`}
              className="axis-label"
              x={x(tick)}
              y={height - 6}
              textAnchor="middle"
            >
              {timeText(tick, span)}
            </text>
          ))}
          {props.limit && props.limit.value <= yMax && (
            <g>
              <line
                className="limit"
                x1={MARGIN.left}
                x2={width - MARGIN.right}
                y1={y(props.limit.value)}
                y2={y(props.limit.value)}
              />
              <text
                className="axis-label"
                x={width - MARGIN.right}
                y={y(props.limit.value) + 14}
                textAnchor="end"
              >
                {props.limit.label}
              </text>
            </g>
          )}
          {series.map((s) => (
            <path key={s.key} className={`line data-${s.tone}`} d={path(s.values)} />
          ))}
          {series.map((s) => {
            if (lastIndex === null || hover !== null) return null;
            const value = s.values[lastIndex];
            const t = times[lastIndex];
            if (value === null || value === undefined || t === undefined) return null;
            return (
              <circle
                key={`end${s.key}`}
                className={`dot data-${s.tone}`}
                cx={x(t)}
                cy={y(value)}
                r={4}
              />
            );
          })}
          {hover !== null && times[hover] !== undefined && (
            <g>
              <line
                className="crosshair"
                x1={x(times[hover] ?? 0)}
                x2={x(times[hover] ?? 0)}
                y1={MARGIN.top}
                y2={MARGIN.top + plotHeight}
              />
              {series.map((s) => {
                const value = s.values[hover];
                if (value === null || value === undefined) return null;
                return (
                  <circle
                    key={`h${s.key}`}
                    className={`dot data-${s.tone}`}
                    cx={x(times[hover] ?? 0)}
                    cy={y(value)}
                    r={4}
                  />
                );
              })}
            </g>
          )}
          <rect
            className="hit"
            x={MARGIN.left}
            y={MARGIN.top}
            width={Math.max(plotWidth, 0)}
            height={Math.max(plotHeight, 0)}
          />
        </svg>
        <input
          type="range"
          className="sr-only"
          min={0}
          max={times.length - 1}
          step={1}
          value={shown ?? times.length - 1}
          aria-label={`${props.label}: pilih waktu (panah kiri/kanan)`}
          aria-valuetext={pointText(shown ?? times.length - 1)}
          onChange={(event) => setHover(Number(event.currentTarget.value))}
          onKeyDown={(event) => {
            if (event.key === "Escape") setHover(null);
          }}
          onBlur={() => setHover(null)}
        />
      </div>
      <details className="chart-table" onToggle={(e) => setShowTable(e.currentTarget.open)}>
        <summary>{props.label}: tabel</summary>
        {showTable && (
          <div className="table-wrap">
            <table>
              <thead>
                <tr>
                  <th>Waktu</th>
                  {series.map((s) => (
                    <th key={s.key}>{s.label}</th>
                  ))}
                </tr>
              </thead>
              <tbody>
                {times
                  .map((t, i) => ({ t, i }))
                  .reverse()
                  .map(({ t, i }) => (
                    <tr key={t}>
                      <td>{fullTimeText(t)}</td>
                      {series.map((s) => {
                        const value = s.values[i];
                        return (
                          <td key={s.key}>
                            {value === null || value === undefined ? "-" : format(value)}
                          </td>
                        );
                      })}
                    </tr>
                  ))}
              </tbody>
            </table>
          </div>
        )}
      </details>
    </div>
  );
}

const RANGE_OPTIONS: [RangeKey, string][] = [
  ["1h", "1 jam"],
  ["24h", "24 jam"],
  ["7d", "7 hari"],
];

export function RangePicker({
  value,
  onChange,
}: {
  value: RangeKey;
  onChange: (range: RangeKey) => void;
}) {
  return (
    <Segmented
      label="Rentang waktu grafik"
      value={value}
      options={RANGE_OPTIONS}
      onChange={onChange}
    />
  );
}

/** Ambil data dari API, ulang tiap `intervalMs`; data lama tetap tampil saat memuat ulang. `path` null = no request. */
export function useRemote<T>(path: string | null, intervalMs: number) {
  const [data, setData] = useState<T | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(path !== null);
  const [updatedAt, setUpdatedAt] = useState<number | null>(null);
  const reloadRef = useRef<() => void>(() => {});

  useEffect(() => {
    if (path === null) return;
    let alive = true;
    const load = () => {
      setLoading(true);
      api<T>("GET", path)
        .then((result) => {
          if (!alive) return;
          setData(result);
          setError(null);
          setUpdatedAt(Date.now());
        })
        .catch((err: unknown) => {
          if (!alive) return;
          setError(err instanceof ApiError || err instanceof Error ? err.message : "Gagal memuat");
        })
        .finally(() => {
          if (alive) setLoading(false);
        });
    };
    reloadRef.current = load;
    load();
    // Halaman yang tidak terlihat tidak meminta apa pun; saat dibuka lagi langsung diperbarui.
    const timer = setInterval(() => {
      if (!document.hidden) load();
    }, intervalMs);
    const visible = () => {
      if (!document.hidden) load();
    };
    document.addEventListener("visibilitychange", visible);
    return () => {
      alive = false;
      clearInterval(timer);
      document.removeEventListener("visibilitychange", visible);
      reloadRef.current = () => {};
    };
  }, [path, intervalMs]);

  return { data, error, loading, updatedAt, reload: () => reloadRef.current() };
}

/** Batas atas sumbu yang rapi (1, 2, 2,5, 5 × 10^n) di atas nilai terbesar. */
export function niceMax(value: number): number {
  if (!(value > 0)) return 1;
  const exponent = 10 ** Math.floor(Math.log10(value));
  for (const factor of [1, 2, 2.5, 5, 10]) if (factor * exponent >= value) return factor * exponent;
  return 10 * exponent;
}
