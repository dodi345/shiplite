import { readFileSync, statSync } from "node:fs";
import { z } from "zod";

// Pintu masuk panel. Engine menulis doors.json; panel hanya membacanya (dibaca ulang saat berubah).

export type Access = { teamDomain: string; aud: string };
export type Doors = {
  ip: string | null;
  ipOpen: boolean;
  domain: string | null;
  access: Access | null;
  tunnel: boolean;
  /** Server metrics cloudflared di loopback, sumber alamat tunnel saat ini. */
  tunnelMetrics: string;
};
/** Dari mana request masuk: pintu IP, domain, atau tunnel; tanpa header = lokal / terowongan SSH. */
export type Entry = "ip" | "domain" | "tunnel" | "local";

const DEFAULT_TUNNEL_METRICS = "http://127.0.0.1:462";

/** Semua pintu tertutup. Terowongan SSH (`local`) tetap bisa masuk. */
export const CLOSED_DOORS: Doors = {
  ip: null,
  ipOpen: false,
  domain: null,
  access: null,
  tunnel: false,
  tunnelMetrics: DEFAULT_TUNNEL_METRICS,
};

/** Hanya http://127.0.0.1:<port>, supaya isi doors.json tidak bisa mengarahkan panel ke URL lain. */
function isMetricsUrl(url: string): boolean {
  const port = Number(/^http:\/\/127\.0\.0\.1:(\d{1,5})$/.exec(url)?.[1] ?? 0);
  return port >= 1 && port <= 65535;
}

const doorsSchema = z.object({
  ip: z.string().min(1).nullable(),
  ipOpen: z.boolean(),
  domain: z.string().min(1).nullable(),
  access: z.object({ teamDomain: z.string().min(1), aud: z.string().min(1) }).nullable(),
  // doors.json dari engine v0.2 belum punya dua kolom ini.
  tunnel: z.boolean().default(false),
  tunnelMetrics: z.string().refine(isMetricsUrl).catch(DEFAULT_TUNNEL_METRICS),
});

export function parseDoors(raw: unknown): Doors {
  return doorsSchema.parse(raw);
}

/** Baca ulang hanya saat mtimeMs/size berubah. File hilang atau rusak = semua pintu tertutup. */
export function createDoorsReader(file: string, log: (m: string) => void): () => Doors {
  let signature = "";
  let cached: Doors = CLOSED_DOORS;
  return () => {
    let next: string;
    try {
      const st = statSync(file);
      next = `${st.mtimeMs}:${st.size}`;
    } catch {
      signature = "";
      cached = CLOSED_DOORS;
      return cached;
    }
    if (next === signature) return cached;
    signature = next;
    try {
      cached = parseDoors(JSON.parse(readFileSync(file, "utf8")));
    } catch {
      log("doors.json rusak: semua pintu ditutup");
      cached = CLOSED_DOORS;
    }
    return cached;
  };
}

/** Tanpa header = `local`; nilai yang tidak dikenal = null (request ditolak). */
export function entryOf(header: string | undefined): Entry | null {
  if (header === undefined) return "local";
  return header === "ip" || header === "domain" || header === "tunnel" ? header : null;
}

export function allowedOrigins(
  doors: Doors,
  entry: Entry,
  port: number,
  devOrigin: string | null,
  tunnelHost: string | null,
): string[] {
  if (entry === "ip") return doors.ip === null ? [] : [`https://${doors.ip}`];
  if (entry === "domain") return doors.domain === null ? [] : [`https://${doors.domain}`];
  if (entry === "tunnel") return tunnelHost === null ? [] : [`https://${tunnelHost}`];
  const origins = [`http://localhost:${port}`, `http://127.0.0.1:${port}`];
  if (devOrigin !== null) origins.push(devOrigin);
  return origins;
}

export function panelUrl(doors: Doors, tunnelHost: string | null): string | null {
  if (doors.domain !== null) return `https://${doors.domain}`;
  if (doors.tunnel && tunnelHost !== null) return `https://${tunnelHost}`;
  if (doors.ipOpen && doors.ip !== null) return `https://${doors.ip}`;
  return null;
}

export function normalizeTeamDomain(text: string): string {
  const team = text
    .trim()
    .replace(/^https?:\/\//, "")
    .replace(/\/+$/, "");
  const host = team.includes(".") ? team : `${team}.cloudflareaccess.com`;
  if (!/^[a-z0-9-]+\.cloudflareaccess\.com$/i.test(host))
    throw new Error("team domain Access tidak valid");
  return host.toLowerCase();
}

const DOMAIN_LABEL_RE = /^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?$/;

/** Nama host huruf kecil, label a-z0-9- (maks 63), minimal satu titik, total maks 253. */
export function isValidDomain(text: string): boolean {
  if (text.length > 253 || !text.includes(".")) return false;
  return text.split(".").every((label) => DOMAIN_LABEL_RE.test(label));
}
