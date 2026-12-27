import type { ReactNode } from "react";

// Ikon garis 24×24 (stroke currentColor), digambar sendiri. Dekoratif: selalu didampingi teks,
// jadi aria-hidden. Ukuran dari CSS (.icon).

function Svg({ children, className }: { children: ReactNode; className?: string }) {
  return (
    <svg
      className={className ? `icon ${className}` : "icon"}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth={1.8}
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
      focusable="false"
    >
      {children}
    </svg>
  );
}

type IconProps = { className?: string };

// ---- Kerangka dan status ---------------------------------------------------------------

const icon = (d: string) => (p: IconProps) => (
  <Svg {...p}>
    <path d={d} />
  </Svg>
);

export const IconApps = icon("M4 4h7v7H4zM13 4h7v7h-7zM4 13h7v7H4zM13 13h7v7h-7z");
export const IconDomain = icon(
  "M12 3a9 9 0 100 18 9 9 0 000-18zM3 12h18M12 3c3 3 3 15 0 18M12 3c-3 3-3 15 0 18",
);
/** A cylinder. */
export const IconDatabase = icon(
  "M12 3c4.4 0 8 1.3 8 3s-3.6 3-8 3-8-1.3-8-3 3.6-3 8-3zM4 6v12c0 1.7 3.6 3 8 3s8-1.3 8-3V6M4 12c0 1.7 3.6 3 8 3s8-1.3 8-3",
);
export const IconBackup = icon(
  "M7 18a4 4 0 01-.5-8 6 6 0 0111.4 1.2A3.5 3.5 0 0117.5 18M12 12v8M9 15l3-3 3 3",
);
export const IconActivity = icon("M3 12h4l3-8 4 16 3-8h4");
export const IconServer = icon("M4 4h16v7H4zM4 13h16v7H4zM8 7.5h.01M8 16.5h.01");
export const IconRuntime = icon("M12 3l8 4.5v9L12 21l-8-4.5v-9zM4 7.5l8 4.5 8-4.5M12 12v9");
/** Two chain links. */
export const IconConnections = icon(
  "M10 14a4 4 0 005.7 0l3-3A4 4 0 0013 5.3l-1.2 1.2M14 10a4 4 0 00-5.7 0l-3 3A4 4 0 0011 18.7l1.2-1.2",
);
export const IconShield = icon("M12 3l7 3v5c0 4.5-3 8-7 10-4-2-7-5.5-7-10V6z");
export const IconLock = icon("M6 11h12v9H6zM8.5 11V8a3.5 3.5 0 017 0v3");
export const IconSettings = icon("M4 7h10M18 7h2M4 17h2M10 17h10M14 5v4M6 15v4");
export const IconGuide = icon("M6 4h13v16H6a2 2 0 01-2-2V6a2 2 0 012-2zM4 18a2 2 0 012-2h13M9 8h6");
/** A gauge. */
export const IconUsage = icon("M5 18a9 9 0 1114 0M12 14l4-4.5");
/** An open door. */
export const IconSpaces = icon("M4 20h16M6 20V6l8-3v17M14 6h4v14M10.5 12h.01");
export const IconAccount = icon("M12 4a4 4 0 100 8 4 4 0 000-8zM5 20a7 7 0 0114 0");
/** The current choice can be changed. */
export const IconUpDown = icon("M8 9.5l4-4 4 4M8 14.5l4 4 4-4");
export const IconSun = icon(
  "M12 8a4 4 0 100 8 4 4 0 000-8zM12 2v2M12 20v2M4.9 4.9l1.4 1.4M17.7 17.7l1.4 1.4M2 12h2M20 12h2M4.9 19.1l1.4-1.4M17.7 6.3l1.4-1.4",
);
export const IconMoon = icon("M20 14.5A8 8 0 119.5 4a6.5 6.5 0 0010.5 10.5z");
export const IconSystem = icon("M3 5h18v11H3zM9 20h6M12 16v4");
export const IconMenu = icon("M4 7h16M4 12h16M4 17h16");
export const IconClose = icon("M6 6l12 12M18 6L6 18");
export const IconExternal = icon("M14 5h5v5M19 5l-8 8M10 6H5v13h13v-5");
export const IconRestart = icon("M20 11a8 8 0 10-2.3 6.3M20 5v6h-6");
export const IconPlus = icon("M12 5v14M5 12h14");
/** Tiga titik: garis sepanjang nol dengan ujung bulat, jadi dibuat lebih tebal. */
export const IconMore = (p: IconProps) => (
  <Svg {...p}>
    <path d="M5 12h.01M12 12h.01M19 12h.01" strokeWidth={3} />
  </Svg>
);
/** Empat ikon status polos, dipakai di dalam lingkaran (.tick) dan notifikasi. */
export const IconTick = icon("M5 12.5l4.5 4.5L19 7.5");
export const IconAlert = icon("M12 6v7M12 17.5h.01");
export const IconCross = icon("M7 7l10 10M17 7L7 17");
export const IconDash = icon("M7 12h10");

// ---- Lainnya ------------------------------------------------------------------------------

export const IconRefresh = (p: IconProps) => (
  <Svg {...p}>
    <path d="M20 12a8 8 0 0 1-14.3 4.9" />
    <path d="M4 12a8 8 0 0 1 14.3-4.9" />
    <path d="M18.5 3.5v4h-4M5.5 20.5v-4h4" />
  </Svg>
);

export const IconLogout = (p: IconProps) => (
  <Svg {...p}>
    <path d="M14.5 4.5h3a2 2 0 0 1 2 2v11a2 2 0 0 1-2 2h-3" />
    <path d="M10 16.5 5.5 12 10 7.5M5.5 12h10" />
  </Svg>
);

/** Busur tipis yang diputar (.spin) selama aksi berjalan. */
export const IconSpinner = (p: IconProps) => (
  <Svg {...p}>
    <circle cx="12" cy="12" r="8" opacity="0.3" />
    <path d="M20 12a8 8 0 0 0-8-8" />
  </Svg>
);
