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

const open: Doors = { ip: "203.0.113.10", ipOpen: true, domain: null, access: null };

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
});

describe("turunan doors", () => {
  it("panelUrl: domain diutamakan; ip hanya kalau ipOpen; tanpa pintu: null", () => {
    expect(panelUrl({ ...open, domain: "panel.example.com" })).toBe("https://panel.example.com");
    expect(panelUrl(open)).toBe("https://203.0.113.10");
    expect(panelUrl({ ...open, ipOpen: false })).toBeNull();
    expect(panelUrl(CLOSED_DOORS)).toBeNull();
  });

  it("allowedOrigins: ip => [https://203.0.113.10]; domain => [https://panel.example.com]; local => localhost:4600, 127.0.0.1:4600, devOrigin", () => {
    const doors: Doors = { ...open, domain: "panel.example.com" };
    expect(allowedOrigins(doors, "ip", 4600, null)).toEqual(["https://203.0.113.10"]);
    expect(allowedOrigins(doors, "domain", 4600, null)).toEqual(["https://panel.example.com"]);
    expect(allowedOrigins(doors, "local", 4600, "http://localhost:5174")).toEqual([
      "http://localhost:4600",
      "http://127.0.0.1:4600",
      "http://localhost:5174",
    ]);
    expect(allowedOrigins(CLOSED_DOORS, "ip", 4600, null)).toEqual([]);
  });

  it("entryOf: persis 'ip' atau 'domain', selain itu local", () => {
    expect(entryOf("ip")).toBe("ip");
    expect(entryOf("domain")).toBe("domain");
    for (const v of [undefined, "", "DOMAIN", "admin"]) expect(entryOf(v)).toBe("local");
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
