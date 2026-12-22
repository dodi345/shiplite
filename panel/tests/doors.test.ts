import { mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  allowedOrigins,
  CLOSED_DOORS,
  createDoorsReader,
  type Doors,
  entryOf,
  normalizeTeamDomain,
  panelUrl,
  parseDoors,
} from "../src/doors.js";

let dir: string;
let file: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "doors-"));
  file = join(dir, "doors.json");
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

const METRICS = "http://127.0.0.1:462";
const TUNNEL_HOST = "abc.trycloudflare.com";
const open: Doors = {
  ip: "203.0.113.10",
  ipOpen: true,
  domain: null,
  access: null,
  tunnel: false,
  tunnelMetrics: METRICS,
};

describe("doors.json", () => {
  it("file doors hilang atau rusak: semua pintu tertutup", () => {
    const logs: string[] = [];
    const read = createDoorsReader(file, (m) => logs.push(m));
    expect(read()).toEqual(CLOSED_DOORS);
    writeFileSync(file, "{bukan json");
    expect(read()).toEqual(CLOSED_DOORS);
    writeFileSync(file, JSON.stringify({ ip: 5 }));
    expect(read()).toEqual(CLOSED_DOORS);
    expect(logs.length).toBeGreaterThan(0);
    expect(() => parseDoors({ ip: null })).toThrow();
  });

  it("file berubah (mtime/size): dibaca ulang; tidak berubah: tidak dibaca ulang", () => {
    const read = createDoorsReader(file, () => {});
    writeFileSync(file, JSON.stringify(open));
    const t = new Date("2026-12-01T00:00:00Z");
    utimesSync(file, t, t);
    expect(read()).toEqual(open);
    // Isi lain, ukuran dan mtime sama: tidak dibaca ulang.
    writeFileSync(file, JSON.stringify({ ...open, ip: "203.0.113.99" }));
    utimesSync(file, t, t);
    expect(read().ip).toBe("203.0.113.10");
    // mtime berubah: dibaca ulang.
    utimesSync(file, new Date("2026-12-02T00:00:00Z"), new Date("2026-12-02T00:00:00Z"));
    expect(read().ip).toBe("203.0.113.99");
    // ukuran berubah: dibaca ulang.
    const closed = { ip: null, ipOpen: false, domain: null, access: null };
    writeFileSync(file, JSON.stringify(closed));
    expect(read()).toEqual(CLOSED_DOORS);
  });

  it("doors.json v0.2 (tanpa tunnel) tetap terbaca: pintu tunnel tertutup, metrics default", () => {
    const old = { ip: "203.0.113.10", ipOpen: true, domain: null, access: null };
    expect(parseDoors(old)).toEqual({ ...old, tunnel: false, tunnelMetrics: METRICS });
    expect(parseDoors({ ...old, tunnel: true }).tunnel).toBe(true);
    expect(() => parseDoors({ ...old, tunnel: "ya" })).toThrow();
  });

  it("tunnelMetrics hanya http://127.0.0.1:<port>; selain itu default, pintu lain tidak ikut tertutup", () => {
    const metrics = (value: unknown) => parseDoors({ ...open, tunnelMetrics: value });
    expect(metrics("http://127.0.0.1:4999").tunnelMetrics).toBe("http://127.0.0.1:4999");
    for (const bad of [
      "http://203.0.113.5:462",
      "https://127.0.0.1:462",
      "http://localhost:462",
      "http://127.0.0.1",
      "http://127.0.0.1:0",
      "http://127.0.0.1:65536",
      "http://127.0.0.1:462/x",
      "http://127.0.0.1:462@evil.example.com",
      "http://127.0.0.1:462\n",
      "",
      null,
      462,
    ])
      expect(metrics(bad)).toEqual(open);
  });
});

describe("turunan doors", () => {
  it("panelUrl: domain → tunnel → ip; tunnel hanya kalau terbuka dan alamatnya diketahui", () => {
    const all: Doors = { ...open, domain: "panel.example.com", tunnel: true };
    expect(panelUrl(all, TUNNEL_HOST)).toBe("https://panel.example.com");
    expect(panelUrl({ ...all, domain: null }, TUNNEL_HOST)).toBe(`https://${TUNNEL_HOST}`);
    expect(panelUrl({ ...all, domain: null }, null)).toBe("https://203.0.113.10");
    expect(panelUrl(open, TUNNEL_HOST)).toBe("https://203.0.113.10");
    expect(panelUrl({ ...open, ipOpen: false }, TUNNEL_HOST)).toBeNull();
    expect(panelUrl(CLOSED_DOORS, null)).toBeNull();
  });

  it("allowedOrigins: satu origin per pintu; tunnel hanya host dari metrics; local => localhost:4600, 127.0.0.1:4600, devOrigin", () => {
    const doors: Doors = { ...open, domain: "panel.example.com", tunnel: true };
    expect(allowedOrigins(doors, "ip", 4600, null, TUNNEL_HOST)).toEqual(["https://203.0.113.10"]);
    expect(allowedOrigins(doors, "domain", 4600, null, TUNNEL_HOST)).toEqual([
      "https://panel.example.com",
    ]);
    expect(allowedOrigins(doors, "tunnel", 4600, "http://localhost:5174", TUNNEL_HOST)).toEqual([
      `https://${TUNNEL_HOST}`,
    ]);
    expect(allowedOrigins(doors, "tunnel", 4600, null, null)).toEqual([]);
    expect(allowedOrigins(doors, "local", 4600, "http://localhost:5174", TUNNEL_HOST)).toEqual([
      "http://localhost:4600",
      "http://127.0.0.1:4600",
      "http://localhost:5174",
    ]);
    expect(allowedOrigins(CLOSED_DOORS, "ip", 4600, null, null)).toEqual([]);
  });

  it("entryOf: 'ip', 'domain', 'tunnel'; tanpa header = local; nilai lain = null", () => {
    expect(entryOf("ip")).toBe("ip");
    expect(entryOf("domain")).toBe("domain");
    expect(entryOf("tunnel")).toBe("tunnel");
    expect(entryOf(undefined)).toBe("local");
    for (const v of ["", "DOMAIN", "admin", "local", "tunnel, ip"]) expect(entryOf(v)).toBeNull();
  });

  it("normalizeTeamDomain melengkapi nama tim dan menolak domain lain", () => {
    expect(normalizeTeamDomain("tim")).toBe("tim.cloudflareaccess.com");
    expect(normalizeTeamDomain("https://Tim.cloudflareaccess.com/")).toBe(
      "tim.cloudflareaccess.com",
    );
    expect(() => normalizeTeamDomain("evil.com")).toThrow("team domain Access tidak valid");
  });
});

describe(".env.example", () => {
  it("contoh doors.json memakai team domain Access lengkap seperti yang ditulis engine", () => {
    const text = readFileSync(join(import.meta.dirname, "..", ".env.example"), "utf8");
    const team = /"teamDomain":\s*"([^"]*)"/.exec(text)?.[1] ?? "";
    expect(team).toMatch(/\.cloudflareaccess\.com$/);
    expect(normalizeTeamDomain(team)).toBe(team);
  });
});
