import { type ReactNode, useEffect, useState } from "react";
import type { AlertLevel, AppInfo, Cert } from "./api";
import { IconCheck, IconError, IconInfo, IconMinus, IconWarning } from "./icons";

// Komponen tampilan bersama. Status selalu = ikon + teks (tidak hanya warna).

export type Tone = "ok" | "warn" | "bad" | "info" | "neutral";

export function ToneIcon({ tone, className }: { tone: Tone; className?: string }) {
  if (tone === "ok") return <IconCheck className={className} />;
  if (tone === "warn") return <IconWarning className={className} />;
  if (tone === "bad") return <IconError className={className} />;
  if (tone === "info") return <IconInfo className={className} />;
  return <IconMinus className={className} />;
}

export function Pill({ tone, children }: { tone: Tone; children: ReactNode }) {
  return (
    <span className={`pill ${tone}`}>
      <ToneIcon tone={tone} />
      {children}
    </span>
  );
}

const healthy = (status: number) => status >= 200 && status < 400;

/** Status satu app untuk tampilan (sidebar, tabel, halaman detail). */
export function appStatus(app: AppInfo): { tone: Tone; label: string } {
  if (!app.current) return { tone: "neutral", label: "Belum deploy" };
  if (app.type === "static") {
    if (!app.lastCheck) return { tone: "ok", label: "Statis" };
    return app.lastCheck.up
      ? { tone: "ok", label: "Sehat" }
      : { tone: "bad", label: "Tidak bisa diakses" };
  }
  if (!app.unit) return { tone: "neutral", label: "Belum deploy" };
  if (app.unit.active === "activating" || app.unit.active === "reloading")
    return { tone: "warn", label: "Sedang start" };
  if (app.unit.active !== "active") return { tone: "bad", label: `Mati (${app.unit.active})` };
  if (app.healthCheck && !healthy(app.healthCheck.status))
    return { tone: "bad", label: "Health gagal" };
  return { tone: "ok", label: "Sehat" };
}

export function AppStatusPill({ app }: { app: AppInfo }) {
  const { tone, label } = appStatus(app);
  return <Pill tone={tone}>{label}</Pill>;
}

const LEVELS: Record<AlertLevel, { tone: Tone; label: string }> = {
  critical: { tone: "bad", label: "Kritis" },
  warning: { tone: "warn", label: "Peringatan" },
  info: { tone: "info", label: "Info" },
};

export function LevelPill({ level }: { level: AlertLevel }) {
  const { tone, label } = LEVELS[level];
  return <Pill tone={tone}>{label}</Pill>;
}

export const levelTone = (level: AlertLevel): Tone => LEVELS[level].tone;

/** Sisa masa berlaku sertifikat. */
export function CertPill({ cert }: { cert: Cert }) {
  if (cert.error !== null || cert.daysLeft === null) return <Pill tone="bad">Bermasalah</Pill>;
  const tone: Tone = cert.daysLeft < 7 ? "bad" : cert.daysLeft < 14 ? "warn" : "ok";
  return <Pill tone={tone}>{cert.daysLeft} hari</Pill>;
}

/** Bar tipis (SVG, tanpa atribut style): biru normal, kuning ≥ 70%, merah ≥ 85%. */
export function Bar({
  value,
  max,
  inline,
  label,
}: {
  value: number;
  max: number;
  inline?: boolean;
  label: string;
}) {
  const fraction = max > 0 ? Math.min(Math.max(value / max, 0), 1) : 0;
  const tone = fraction >= 0.85 ? "bad" : fraction >= 0.7 ? "warn" : "";
  return (
    <svg
      className={inline ? "bar inline" : "bar"}
      role="img"
      aria-label={`${label}: ${Math.round(fraction * 100)}%`}
      preserveAspectRatio="none"
      viewBox="0 0 100 6"
    >
      <rect className="track" x="0" y="0" width="100" height="6" />
      <rect className={`fill ${tone}`} x="0" y="0" width={fraction * 100} height="6" />
    </svg>
  );
}

export function Card({
  title,
  description,
  actions,
  flush,
  children,
  className,
}: {
  title?: ReactNode;
  description?: ReactNode;
  actions?: ReactNode;
  flush?: boolean;
  children: ReactNode;
  className?: string;
}) {
  return (
    <section className={className ? `card ${className}` : "card"}>
      {(title || actions) && (
        <div className="card-header">
          <div>
            {title && <h2 className="card-title">{title}</h2>}
            {description && <p className="card-desc">{description}</p>}
          </div>
          {actions}
        </div>
      )}
      <div className={flush ? "card-body flush" : "card-body"}>{children}</div>
    </section>
  );
}

export function Callout({ tone, children }: { tone: Tone; children: ReactNode }) {
  return (
    <div className={`callout ${tone}`} role={tone === "bad" ? "alert" : "status"}>
      <ToneIcon tone={tone} />
      <div>{children}</div>
    </div>
  );
}

export function Empty({
  tone,
  title,
  children,
}: {
  tone?: Tone;
  title: string;
  children?: ReactNode;
}) {
  return (
    <div className="empty">
      <ToneIcon tone={tone ?? "neutral"} />
      <p className="empty-title">{title}</p>
      {children && <p>{children}</p>}
    </div>
  );
}

export function PageState({ error }: { error?: string | null }) {
  return error ? (
    <div className="page-state">
      <Callout tone="bad">{error}</Callout>
    </div>
  ) : (
    <p className="page-state">Memuat…</p>
  );
}

/** Pilihan satu dari beberapa (tombol bersebelahan). */
export function Segmented<T extends string>({
  label,
  value,
  options,
  onChange,
}: {
  label: string;
  value: T;
  options: [T, string][];
  onChange: (value: T) => void;
}) {
  return (
    <fieldset className="segmented">
      <legend className="sr-only">{label}</legend>
      {options.map(([key, text]) => (
        <button key={key} type="button" aria-pressed={value === key} onClick={() => onChange(key)}>
          {text}
        </button>
      ))}
    </fieldset>
  );
}

/** Tab dengan pola ARIA tablist; panah kiri/kanan berpindah tab. */
export function Tabs<T extends string>({
  label,
  value,
  tabs,
  onChange,
}: {
  label: string;
  value: T;
  tabs: [T, string][];
  onChange: (value: T) => void;
}) {
  return (
    <div className="tabs" role="tablist" aria-label={label}>
      {tabs.map(([key, text], index) => (
        <button
          key={key}
          type="button"
          role="tab"
          id={`tab-${key}`}
          aria-selected={value === key}
          aria-controls={`panel-${key}`}
          tabIndex={value === key ? 0 : -1}
          className="tab"
          onClick={() => onChange(key)}
          onKeyDown={(event) => {
            if (event.key !== "ArrowRight" && event.key !== "ArrowLeft") return;
            const next =
              tabs[(index + (event.key === "ArrowRight" ? 1 : tabs.length - 1)) % tabs.length];
            if (!next) return;
            onChange(next[0]);
            document.getElementById(`tab-${next[0]}`)?.focus();
          }}
        >
          {text}
        </button>
      ))}
    </div>
  );
}

/** Tombol dua langkah: klik pertama minta konfirmasi (5 detik), klik kedua menjalankan. */
export function ConfirmButton({
  label,
  confirmLabel,
  onConfirm,
  disabled,
  icon,
  className,
}: {
  label: string;
  confirmLabel: string;
  onConfirm: () => void;
  disabled?: boolean;
  icon?: ReactNode;
  className?: string;
}) {
  const [armed, setArmed] = useState(false);
  useEffect(() => {
    if (!armed) return;
    const timer = setTimeout(() => setArmed(false), 5000);
    return () => clearTimeout(timer);
  }, [armed]);
  return (
    <button
      type="button"
      className={armed ? "btn danger" : `btn ${className ?? ""}`}
      disabled={disabled}
      onClick={() => {
        if (armed) {
          setArmed(false);
          onConfirm();
        } else {
          setArmed(true);
        }
      }}
    >
      {icon}
      {armed ? confirmLabel : label}
    </button>
  );
}

/** Waktu sekarang yang diperbarui berkala (untuk teks "x detik lalu"). */
export function useNow(intervalMs: number): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), intervalMs);
    return () => clearInterval(timer);
  }, [intervalMs]);
  return now;
}
