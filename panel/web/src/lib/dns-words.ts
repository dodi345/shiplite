import type { DnsStatus, DomainCheck, JobView, Session } from "../api";
import { sentence } from "../format";
import type { ToastInput } from "../toast";
import type { Status } from "../ui/controls";
import { jobResult } from "./job-result";
import { joinWords } from "./runtime-rules";

type Zones = { zones: unknown[]; outside: { domain: string }[] };

/**
 * Domain di luar zona token. Engine (ensureAppDns di engine/lib/dns.js) menolak deployment-nya, kecuali jika token
 * tidak melihat zona apa pun: itu dianggap masalah token, jadi hanya diperingatkan.
 */
export const outsideText = ({ zones }: Zones): string =>
  zones.length === 0
    ? "Token Cloudflare tidak dapat melihat zona apa pun, jadi DNS domain ini tidak diatur. Deployment tetap berjalan. Periksa izin Zone:Read dan zona yang termasuk dalam token, lalu ganti tokennya."
    : "Zonanya belum ada di akun Cloudflare atau belum termasuk dalam token, sehingga deployment berikutnya ditolak. Tambahkan domain ini ke Cloudflare, ganti nameserver-nya di penyedia domain Anda, lalu sertakan zonanya dalam token. Jika DNS-nya Anda atur sendiri, ubah domain ini ke mode manual.";

/** Hasil Sinkronkan DNS yang terhalang domain di luar token; null = notifikasi biasa sudah cukup. */
export function syncResult(job: JobView, { zones, outside }: Zones): ToastInput | null {
  const result = jobResult(job);
  if (job.status !== "failed" || result.tone !== "warn" || outside.length === 0) return null;
  if (zones.length === 0)
    return {
      ...result,
      description:
        "Token Cloudflare tidak dapat melihat zona apa pun, jadi DNS tidak diatur. Deployment tetap berjalan. Periksa izin Zone:Read dan zona yang termasuk dalam token, lalu ganti tokennya.",
    };
  return {
    ...result,
    description: `${joinWords(outside.map(({ domain }) => domain))} belum dapat diatur karena zonanya tidak ada di akun Cloudflare atau tidak termasuk dalam token. Tambahkan zonanya dan perbarui token, atau ubah domain tersebut ke mode manual; jika tidak, deployment berikutnya ditolak. Baca log untuk memeriksa domain lainnya.`,
  };
}

/** Alasan konflik dari decideRecord (engine/lib/dns.js) menjadi penjelasan dan langkah berikutnya. */
export function conflictText(reason: string | null): string {
  const owner = /^dipakai (?:aplikasi|app) "(.+)"$/.exec(reason ?? "")?.[1];
  if (owner)
    return `Domain ini sudah digunakan oleh aplikasi ${owner}. Hapus domain ini dari salah satu deploy.json, lalu lakukan deployment.`;
  // The app is in a space this user cannot see.
  if (reason === "dipakai aplikasi lain" || reason === "dipakai app lain")
    return "Domain ini sudah digunakan oleh aplikasi lain di server ini. Hubungi pengelola server jika domain ini milik Anda.";
  const types = /^sudah (?:memiliki|punya) record (\S+) yang tidak dibuat platform$/.exec(
    reason ?? "",
  )?.[1];
  if (types)
    return `Sudah ada catatan ${types.split("+").join(" dan ")} yang tidak dibuat oleh Shiplite. Hapus catatan tersebut di Cloudflare, lalu sinkronkan DNS.`;
  const text = sentence(reason);
  return text.charAt(0).toUpperCase() + text.slice(1);
}

/** Address for a DNS record made by hand; null = not known. */
export const serverAddress = (dns: DnsStatus | null): string | null =>
  (dns?.configured ? dns.originIp : null) ?? dns?.serverIp ?? null;

/** Is it left to a manager to ask for that address elsewhere? The DNS state could not be read, and it has the address. */
export const asksDoors = (
  role: Session["role"],
  dns: DnsStatus | null,
  error: string | null,
): boolean => role === "manager" && error !== null && serverAddress(dns) === null;

// ---- Automatic or manual ------------------------------------------------------------------------

export type DomainMode = "auto" | "manual";
/** The mode belongs to the domain, so a changed domain needs its own. */
export type DomainDns = { domain: string; mode: DomainMode };

/** The most specific of these zones that contains the domain. */
export function zoneOf(domain: string, zones: string[]): string | null {
  const found = zones.filter((zone) => domain === zone || domain.endsWith(`.${zone}`));
  return found.sort((a, b) => b.length - a.length)[0] ?? null;
}

/** Zones known to the panel. Without `zoneNames` these are only the zones already in use. */
export const knownZones = (dns: DnsStatus | null): string[] =>
  dns?.configured ? (dns.zoneNames ?? dns.zones.map(({ name }) => name)) : [];

/** ok = can be chosen; unsure = can be chosen, but the zones of the token are unknown; off = not offered. */
export type AutoOption = {
  state: "ok" | "unsure" | "off";
  text: string;
  /** Connecting or changing the token helps. */
  fix: "connect" | "token" | null;
};

/** Can Shiplite manage this domain through Cloudflare? `dns` null = its state could not be read. */
export function autoOption(domain: string, dns: DnsStatus | null): AutoOption {
  if (dns === null)
    return { state: "off", text: "Keadaan Cloudflare tidak dapat dibaca saat ini.", fix: null };
  if (!dns.configured)
    return { state: "off", text: "Memerlukan akun Cloudflare yang terhubung.", fix: "connect" };
  const zone = zoneOf(domain, knownZones(dns));
  if (zone !== null)
    return {
      state: "ok",
      text: `Shiplite membuat dan memperbarui catatan DNS-nya di zona ${zone}.`,
      fix: null,
    };
  if (!dns.zoneNames)
    return {
      state: "unsure",
      text: "Pilih ini hanya jika zona domain ini ada di akun Cloudflare yang terhubung. Jika tidak ada, deployment ditolak.",
      fix: null,
    };
  return {
    state: "off",
    text:
      dns.zoneNames.length === 0
        ? "Token Cloudflare tidak dapat melihat zona apa pun."
        : "Zona domain ini tidak ada di akun Cloudflare yang terhubung, atau belum termasuk dalam token.",
    fix: "token",
  };
}

/** Automatic only if the zone is certainly there; everything else keeps working as manual. */
export const proposeMode = ({ state }: AutoOption): DomainMode =>
  state === "ok" ? "auto" : "manual";

type AppDomain = { domain: string; app: string };

/**
 * Domains whose record the user makes. Without Cloudflare that is every app domain, whatever its stored mode. The
 * address of the panel is never listed, as in the answer of the engine: it belongs to Pengaturan.
 */
export function manualDomains(
  dns: DnsStatus,
  apps: { name: string; domains: string[] }[],
): AppDomain[] {
  if (dns.configured) return dns.manual ?? [];
  return apps
    .filter(({ name }) => name !== "panel")
    .flatMap(({ name, domains }) => domains.map((domain) => ({ domain, app: name })));
}

/** A domain that several apps share is one line, with the names of all of them. */
export function oncePerDomain<Row extends AppDomain>(rows: Row[]): (Row & { apps: string[] })[] {
  const lines = new Map<string, Row & { apps: string[] }>();
  for (const row of rows) {
    const line = lines.get(row.domain);
    if (line) line.apps.push(row.app);
    else lines.set(row.domain, { ...row, apps: [row.app] });
  }
  return [...lines.values()];
}

/** Name of the record as providers ask for it: "@" for the zone itself. Unknown zone = the full name. */
export function recordName(domain: string, zone: string | null): string {
  if (zone === null) return domain;
  return domain === zone ? "@" : domain.slice(0, -zone.length - 1);
}

// ---- Check of a manual domain -------------------------------------------------------------------

type CheckWords = { status: Status; label: string; text: string };

/**
 * This server and another address together. The engine joins the answers of two resolvers, so after a correct change
 * one of them can still give the old address: this does not prove that a wrong record exists.
 */
const mixedAnswer = ({ state, a, expected }: DomainCheck): boolean =>
  state === "elsewhere" && expected !== null && a.includes(expected);

/** What the check found, with the next step. Old answers stay visible for a while, so a recent change may only need time. */
export function checkWords(result: DomainCheck): CheckWords {
  const { state, a, aaaa, expected } = result;
  if (state === "ok")
    return { status: "ok", label: "Sudah benar", text: "Domain ini mengarah ke server ini." };
  if (state === "missing")
    return {
      status: "warn",
      label: "Belum dibuat",
      text: "Buat catatan A di atas di penyedia domain Anda. Catatan baru dapat memerlukan beberapa menit hingga terbaca.",
    };
  if (state === "elsewhere") {
    const others = joinWords(a.filter((ip) => ip !== expected));
    if (mixedAnswer(result))
      return {
        status: "warn",
        label: "Alamat lain masih terbaca",
        text: `Jika catatan A-nya baru saja Anda ganti, tunggu sampai perubahannya terbaca di semua server DNS. Jika catatan dengan nilai ${others} masih ada di penyedia domain Anda, hapus catatan tersebut.`,
      };
    return {
      status: "warn",
      label: "Mengarah ke alamat lain",
      text: `Alamat yang ditemukan: ${others}. Ini wajar jika domain memakai CDN atau proxy. Jika tidak, ganti nilai catatan A-nya dengan nilai di atas. Jika baru saja Anda ganti, tunggu sampai perubahannya terbaca.`,
    };
  }
  if (state === "ipv6")
    return {
      status: "warn",
      label: "Alamat IPv6 berbeda",
      text: `Catatan AAAA mengarah ke ${joinWords(aaaa)}, yang bukan milik server ini. Hapus catatan AAAA tersebut${a.length === 0 ? ", lalu buat catatan A di atas" : ""}. Jika baru saja Anda hapus, tunggu sampai perubahannya terbaca.`,
    };
  return {
    status: "off",
    label: "Belum dapat dipastikan",
    text: "Server DNS publik tidak menjawab. Periksa lagi beberapa saat kemudian.",
  };
}

/**
 * `deployed` false = the app has never been deployed, so nothing asks for a certificate yet. A valid certificate only
 * says that this server presents it; visitors get here only if the record is right too.
 */
export function certificateWords(result: DomainCheck, deployed: boolean): CheckWords {
  const { state, certificate } = result;
  if (certificate === "ok")
    return state === "ok" && deployed
      ? { status: "ok", label: "Siap", text: "Domain ini dapat dibuka melalui HTTPS." }
      : {
          status: "ok",
          label: "Terpasang",
          text: "Sertifikat domain ini sudah terpasang di server ini.",
        };
  return {
    status: "off",
    label: "Menunggu",
    text: !deployed
      ? "Sertifikat dibuat otomatis setelah deployment pertama."
      : state === "ok"
        ? "Sertifikat sedang dibuat otomatis. Wajar jika memerlukan beberapa menit setelah catatan DNS benar."
        : mixedAnswer(result)
          ? "Sertifikat dibuat otomatis. Selama alamat lain masih terbaca, pembuatannya dapat tertunda."
          : state === "elsewhere"
            ? "Sertifikat dibuat otomatis setelah permintaan ke domain ini sampai ke server ini. Jika domain memakai CDN atau proxy, pastikan layanan tersebut meneruskannya ke alamat server ini."
            : "Sertifikat dibuat otomatis setelah catatan DNS benar.",
  };
}

/** Nothing left to wait for, so automatic checks stop. Only another address, with a certificate, is a CDN that works. */
export function checkSettled(result: DomainCheck, deployed: boolean): boolean {
  const { state, certificate } = result;
  if (!deployed) return state === "ok";
  return (
    certificate === "ok" && (state === "ok" || (state === "elsewhere" && !mixedAnswer(result)))
  );
}
