import { type InputHTMLAttributes, type ReactNode, type Ref, useLayoutEffect, useRef } from "react";
import { Link, NavLink, useLocation } from "react-router";
import type { AppType } from "../api";
import { IconAlert, IconCross, IconDash, IconTick } from "../icons";
import {
  FRAMEWORK_LOGOS,
  type Framework,
  LANGUAGE_LOGOS,
  type Language,
  LOGOS,
  type Logo,
} from "./logos";

// Potongan tampilan bersama. Warna hanya ada di titik/ikon status dan selalu disertai teks.

export type Status = "ok" | "warn" | "bad" | "off";

export function Pill({ status, children }: { status: Status; children: ReactNode }) {
  return <span className={`pill ${status}`}>{children}</span>;
}

const TICKS = { ok: IconTick, warn: IconAlert, bad: IconCross, off: IconDash };

/** Ikon status bulat untuk awal baris; selalu didampingi teks. */
export function Tick({ status }: { status: Status }) {
  const Icon = TICKS[status];
  return (
    <span className={`tick ${status}`}>
      <Icon />
    </span>
  );
}

/** Jejak lokasi di atas judul halaman yang berada di dalam halaman lain. */
export function Crumb({ to, label, current }: { to: string; label: string; current: string }) {
  return (
    <nav className="crumb" aria-label="Lokasi">
      <Link to={to}>{label}</Link>
      <span aria-hidden="true">/</span>
      <span className="cut">{current}</span>
    </nav>
  );
}

export function PageHead({
  title,
  text,
  actions,
}: {
  title: string;
  text?: ReactNode;
  actions?: ReactNode;
}) {
  return (
    <div className="head">
      <div>
        <h1>{title}</h1>
        {text && <p>{text}</p>}
      </div>
      {actions && <div className="acts">{actions}</div>}
    </div>
  );
}

/** `pad`: isi diberi jarak tepi. Tanpa `pad` untuk daftar dan tabel yang menempel ke tepi kartu. */
export function Card({
  id,
  title,
  text,
  actions,
  footer,
  pad,
  children,
}: {
  /** The part of an address that leads here; the page itself goes there. */
  id?: string;
  title?: ReactNode;
  text?: ReactNode;
  actions?: ReactNode;
  footer?: ReactNode;
  pad?: boolean;
  children?: ReactNode;
}) {
  return (
    <section className="card" id={id} tabIndex={id === undefined ? undefined : -1}>
      {(title || actions) && (
        <header>
          <div>
            {title && <h2>{title}</h2>}
            {text && <p>{text}</p>}
          </div>
          {actions && <div className="acts">{actions}</div>}
        </header>
      )}
      {pad ? <div className="pad">{children}</div> : children}
      {footer && <footer>{footer}</footer>}
    </section>
  );
}

/** Pemberitahuan di dalam halaman. `bad` langsung dibacakan pembaca layar. */
export function Notice({
  status,
  title,
  children,
  action,
}: {
  status: Status;
  title?: string;
  children?: ReactNode;
  action?: ReactNode;
}) {
  return (
    <div className="alert" role={status === "bad" ? "alert" : "status"}>
      <Tick status={status} />
      <p>
        {title && <strong>{title}</strong>}
        {children}
      </p>
      {action}
    </div>
  );
}

export function Empty({
  title,
  children,
  action,
}: {
  title: string;
  children?: ReactNode;
  action?: ReactNode;
}) {
  return (
    <div className="empty">
      <h2>{title}</h2>
      {children && <p>{children}</p>}
      {action}
    </div>
  );
}

/** Label di atas satu isian. `children` = input, select, atau textarea. */
export function Field({
  label,
  hint,
  children,
}: {
  label: ReactNode;
  hint?: ReactNode;
  children: ReactNode;
}) {
  return (
    // biome-ignore lint/a11y/noLabelWithoutControl: isiannya ada di children
    <label className="f">
      {label}
      {hint && <small>{hint}</small>}
      {children}
    </label>
  );
}

/** Isian kode 2FA: hanya 6 angka; spasi dari hasil tempel dibuang. */
export function CodeInput({
  onChange,
  ref,
  ...props
}: Omit<InputHTMLAttributes<HTMLInputElement>, "onChange" | "type"> & {
  onChange?: (code: string) => void;
  ref?: Ref<HTMLInputElement>;
}) {
  return (
    <input
      {...props}
      ref={ref}
      type="text"
      className="code"
      inputMode="numeric"
      autoComplete="one-time-code"
      pattern="\d{6}"
      onChange={(event) => {
        const code = event.target.value.replace(/\D/g, "").slice(0, 6);
        event.target.value = code;
        onChange?.(code);
      }}
    />
  );
}

export const Spinner = () => <span className="spin" aria-hidden="true" />;

/** Bagian halaman yang punya alamat sendiri: [alamat, teks]. */
export function NavTabs({
  label,
  tabs,
  attention = [],
}: {
  label: string;
  tabs: [string, string][];
  /** Addresses of tabs whose content needs attention. */
  attention?: string[];
}) {
  const ref = useRef<HTMLElement>(null);
  const { pathname } = useLocation();
  // Di layar sempit barisnya dapat digeser; bagian yang baru aktif harus terlihat.
  // biome-ignore lint/correctness/useExhaustiveDependencies: dijalankan ulang tiap pindah bagian
  useLayoutEffect(() => {
    const nav = ref.current;
    const current = nav?.querySelector<HTMLElement>("[aria-current]");
    if (nav && current) nav.scrollLeft = current.offsetLeft - nav.offsetLeft - 40;
  }, [pathname]);
  return (
    <nav className="tabs" aria-label={label} ref={ref}>
      {tabs.map(([to, text]) => (
        <NavLink key={to} to={to} end>
          {text}
          {attention.includes(to) && (
            <span className="tab-mark" title="Perlu diperiksa">
              <span className="sr-only"> (perlu diperiksa)</span>
            </span>
          )}
        </NavLink>
      ))}
    </nav>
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
    <fieldset className="seg">
      <legend className="sr-only">{label}</legend>
      {options.map(([key, text]) => (
        <button key={key} type="button" aria-pressed={value === key} onClick={() => onChange(key)}>
          {text}
        </button>
      ))}
    </fieldset>
  );
}

/** Batang pemakaian. SVG, bukan lebar lewat atribut style. `status` colours it only for warn and bad. */
export function Meter({
  value,
  max,
  label,
  status = "ok",
  tone,
}: {
  value: number;
  max: number;
  label: string;
  status?: Status;
  /** Colour of what is measured. A warning keeps its own colour. */
  tone?: "cpu" | "ram" | "disk";
}) {
  const fraction = max > 0 ? Math.min(Math.max(value / max, 0), 1) : 0;
  return (
    <svg
      className={`meter ${status}${tone && status === "ok" ? ` data-${tone}` : ""}`}
      role="img"
      aria-label={`${label}: ${Math.round(fraction * 100)}%`}
      preserveAspectRatio="none"
      viewBox="0 0 100 6"
    >
      <rect className="track" width="100" height="6" />
      <rect className="fill" width={fraction * 100} height="6" />
    </svg>
  );
}

/**
 * Logo di samping nama aplikasi: framework, lalu bahasa, lalu tipe. null = belum pernah di-deploy. Nilai yang belum
 * dikenal panel dilewati.
 */
export function LangMark({
  type,
  language,
  framework,
  big,
}: {
  type: AppType | null;
  language?: Language | null;
  framework?: Framework | null;
  big?: boolean;
}) {
  const logo =
    (framework && Object.hasOwn(FRAMEWORK_LOGOS, framework)
      ? FRAMEWORK_LOGOS[framework]
      : undefined) ??
    (language && Object.hasOwn(LANGUAGE_LOGOS, language) ? LANGUAGE_LOGOS[language] : undefined) ??
    (type === null ? undefined : LOGOS[type]);
  return (
    <span className={big ? "av big" : "av"} aria-hidden="true">
      {logo === undefined ? "?" : <LogoArt logo={logo} />}
    </span>
  );
}

export function LogoArt({ logo }: { logo: Logo }) {
  if ("parts" in logo) {
    return (
      <svg viewBox={logo.viewBox} aria-hidden="true" focusable="false">
        {logo.parts.map((part) => (
          <path
            key={part.d}
            fill={part.fill}
            fillRule={part.evenOdd ? "evenodd" : undefined}
            d={part.d}
          />
        ))}
      </svg>
    );
  }
  return (
    <svg
      className={logo.min24 ? "min24" : undefined}
      viewBox="0 0 24 24"
      fill={logo.color}
      aria-hidden="true"
      focusable="false"
    >
      <path d={logo.path} />
    </svg>
  );
}
