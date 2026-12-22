import { readFileSync, statSync } from "node:fs";
import { z } from "zod";

// Pintu masuk panel. Engine menulis doors.json; panel hanya membacanya (dibaca ulang saat berubah).

export type Access = { teamDomain: string; aud: string };
export type Doors = {
  ip: string | null;
  ipOpen: boolean;
  domain: string | null;
  access: Access | null;
};
/** Dari mana request masuk: pintu IP, pintu domain, atau tanpa header (lokal / terowongan SSH). */
export type Entry = "ip" | "domain" | "local";

export const CLOSED_DOORS: Doors = { ip: null, ipOpen: false, domain: null, access: null };

const doorsSchema = z.object({
  ip: z.string().min(1).nullable(),
  ipOpen: z.boolean(),
  domain: z.string().min(1).nullable(),
  access: z.object({ teamDomain: z.string().min(1), aud: z.string().min(1) }).nullable(),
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

export function entryOf(header: string | undefined): Entry {
  return header === "ip" || header === "domain" ? header : "local";
}

export function allowedOrigins(
  doors: Doors,
  entry: Entry,
  port: number,
  devOrigin: string | null,
): string[] {
  if (entry === "ip") return doors.ip === null ? [] : [`https://${doors.ip}`];
  if (entry === "domain") return doors.domain === null ? [] : [`https://${doors.domain}`];
  const origins = [`http://localhost:${port}`, `http://127.0.0.1:${port}`];
  if (devOrigin !== null) origins.push(devOrigin);
  return origins;
}

export function panelUrl(doors: Doors): string | null {
  if (doors.domain !== null) return `https://${doors.domain}`;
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
