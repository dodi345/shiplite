import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createStepUp } from "../src/auth/step-up.js";
import { codeAt, generateSecret } from "../src/auth/totp.js";
import { openStore, type Store, type User } from "../src/store.js";

const MINUTE = 60_000;
const START = 1_795_600_000_000;
const WRONG = { ok: false, status: 403, error: "Kode 2FA salah." };
const MALFORMED = { ok: false, status: 400, error: "Kode 2FA terdiri dari 6 angka." };
const USED = {
  ok: false,
  status: 403,
  error: "Kode ini sudah digunakan. Tunggu kode berikutnya.",
};

let dir: string;
let file: string;
let now: number;
let secret: string;
let store: Store;

const open = () => openStore(file, () => new Date(now));
const user = (name = "admin") => store.findUser(name) as User;
const session = (name = "admin") => store.createSession(user(name).id, 12).token;
const stepUp = (token: string, code: unknown, who = user()) =>
  createStepUp({ store, now: () => now })(who, token, code);
const code = (offset = 0) => codeAt(secret, Math.floor(now / 30_000) + offset);
/** Kode 6 digit yang pasti bukan kode langkah mana pun di sekitar sekarang. */
const wrongCode = () => {
  const near = [-1, 0, 1].map((offset) => code(offset));
  return ["000000", "111111", "222222", "333333"].find((c) => !near.includes(c)) as string;
};

beforeEach(() => {
  dir = mkdtempSync(path.join(tmpdir(), "panel-step-up-"));
  file = path.join(dir, "panel.db");
  now = START;
  secret = generateSecret();
  store = open();
  store.upsertUser("admin", "hash", secret);
});
afterEach(() => {
  store.close();
  rmSync(dir, { recursive: true, force: true });
});

describe("kode 2FA per aksi", () => {
  it("kode benar sekali; kode yang sama kedua kali ditolak tanpa menambah hitungan", () => {
    const token = session();
    const before = user();
    expect(stepUp(token, code())).toEqual({ ok: true });
    expect(stepUp(token, code())).toEqual(USED);
    // Permintaan bersamaan masih memegang data user sebelum kode dipakai.
    expect(stepUp(token, code(), before)).toEqual(USED);
    expect(store.countCodeFailures(user().id)).toBe(0);
    now += 30_000;
    expect(stepUp(token, code())).toEqual({ ok: true });
  });

  it("kode benar tidak menghapus hitungan kode salah: gagal kelima tetap mengakhiri sesi", () => {
    // Cookie curian memakai sesi yang sama dengan pemilik, jadi kode pemilik tidak boleh memberi jatah tebakan baru.
    const token = session();
    for (let i = 1; i <= 4; i += 1) {
      expect(stepUp(token, wrongCode())).toEqual(WRONG);
      expect(store.countCodeFailures(user().id)).toBe(i);
    }
    expect(stepUp(token, ` ${code()} `)).toEqual({ ok: true });
    expect(store.countCodeFailures(user().id)).toBe(4);
    expect(stepUp(token, wrongCode())).toMatchObject({ ok: false, status: 401 });
    expect(store.findSession(token)).toBeNull();
  });

  it("tanpa kode atau bukan 6 angka → 400 dan tidak dihitung; saat diblokir tetap 429", () => {
    const token = session();
    const malformed = [undefined, null, 123456, "", "12345", "1234567", "12345a", "123 456"];
    for (const bad of malformed) expect(stepUp(token, bad)).toEqual(MALFORMED);
    expect(store.countCodeFailures(user().id)).toBe(0);
    expect(store.findSession(token)).not.toBeNull();
    for (let i = 0; i < 5; i += 1) store.addCodeFailure(user().id);
    for (const bad of malformed) expect(stepUp(token, bad)).toMatchObject({ status: 429 });
  });

  it("lima salah → sesi dihapus; store dibuka ulang (panel restart) → hitungan tetap ada", () => {
    const other = session();
    const token = session();
    for (let i = 0; i < 4; i += 1) expect(stepUp(token, wrongCode())).toEqual(WRONG);
    store.close();
    store = open();
    expect(store.findSession(token)).not.toBeNull();
    expect(stepUp(token, wrongCode())).toMatchObject({ ok: false, status: 401 });
    expect(store.findSession(token)).toBeNull();
    expect(store.findSession(other)).not.toBeNull();

    store.close();
    store = open();
    // Masuk lagi: kode yang benar pun tidak diperiksa, jadi tidak terpakai dan tidak menambah hitungan.
    const again = session();
    expect(stepUp(again, code())).toMatchObject({ ok: false, status: 429 });
    expect(user().totpLastStep).toBeNull();
    expect(store.countCodeFailures(user().id)).toBe(5);
    expect(store.findSession(again)).not.toBeNull();
    now += 15 * MINUTE;
    expect(stepUp(again, code())).toEqual({ ok: true });
  });

  it("hitungan per pengguna dan hanya 15 menit terakhir", () => {
    store.upsertUser("budi", "hash", generateSecret());
    const admin = user().id;
    expect(store.addCodeFailure(admin)).toBe(1);
    now += 10 * MINUTE;
    expect(store.addCodeFailure(admin)).toBe(2);
    expect(store.countCodeFailures(user("budi").id)).toBe(0);
    now += 5 * MINUTE;
    expect(store.countCodeFailures(admin)).toBe(1);
    expect(store.addCodeFailure(admin)).toBe(2);
    expect(store.db.prepare("SELECT COUNT(*) AS n FROM code_failures").get()).toEqual({ n: 2 });
  });

  it("kegagalan bertanggal masa depan (jam server mundur) tidak ikut dihitung", () => {
    const admin = user().id;
    for (let i = 0; i < 5; i += 1) store.addCodeFailure(admin);
    now -= 60 * MINUTE;
    expect(store.countCodeFailures(admin)).toBe(0);
    expect(stepUp(session(), code())).toEqual({ ok: true });
    expect(store.addCodeFailure(admin)).toBe(1);
  });

  it("mengatur ulang pengguna (upsertUser) menghapus hitungan, bukaan, dan pekerjaan exec miliknya saja", () => {
    store.upsertUser("budi", "hash", generateSecret());
    for (const name of ["admin", "budi"]) {
      const token = session(name);
      store.unlock(token, "tools");
      store.rememberExecJob(token, `job-${name}`);
      store.addCodeFailure(user(name).id);
    }
    store.upsertUser("admin", "hash-baru", generateSecret());
    expect(store.countCodeFailures(user().id)).toBe(0);
    expect(store.countCodeFailures(user("budi").id)).toBe(1);
    expect(store.db.prepare("SELECT job_id FROM exec_jobs").all()).toEqual([
      { job_id: "job-budi" },
    ]);
    expect(store.db.prepare("SELECT COUNT(*) AS n FROM unlocks").get()).toEqual({ n: 1 });
  });

  it("sesi yang sudah berakhir saat body dibaca → 401, kode tidak terpakai", () => {
    const token = session();
    const who = user();
    store.deleteSession(token);
    expect(stepUp(token, code(), who)).toMatchObject({ ok: false, status: 401 });
    expect(user().totpLastStep).toBeNull();
    store.deleteUser(who.id);
    expect(stepUp(token, wrongCode(), who)).toMatchObject({ ok: false, status: 401 });
  });
});

describe("bukaan 10 menit dan pekerjaan exec", () => {
  it("bukaan berlaku untuk app dan sesi itu saja, habis setelah 10 menit, dan ikut hilang saat logout", () => {
    const token = session();
    const other = session();
    expect(store.unlock(token, "tools")).toBe(new Date(START + 10 * MINUTE).toISOString());
    expect(store.isUnlocked(token, "tools")).toBe(true);
    expect(store.isUnlocked(token, "words")).toBe(false);
    expect(store.isUnlocked(other, "tools")).toBe(false);
    now += 10 * MINUTE - 1;
    expect(store.isUnlocked(token, "tools")).toBe(true);
    now += 1;
    expect(store.isUnlocked(token, "tools")).toBe(false);

    // Membuka lagi memperpanjang; entri kedaluwarsa milik app lain dibuang saat menulis.
    store.unlock(token, "words");
    store.unlock(token, "words");
    expect(store.db.prepare("SELECT app FROM unlocks").all()).toEqual([{ app: "words" }]);
    store.deleteSession(token);
    expect(store.isUnlocked(token, "words")).toBe(false);
    expect(store.db.prepare("SELECT app FROM unlocks").all()).toEqual([]);
    // Sesi berakhir di tengah permintaan: tidak ada yang dibuka, tidak ada error.
    store.unlock(token, "words");
    expect(store.isUnlocked(token, "words")).toBe(false);
  });

  it("bukaan habis bersama sesinya; database hanya menyimpan hash token", () => {
    const token = store.createSession(user().id, 1).token;
    now += 55 * MINUTE;
    store.unlock(token, "tools");
    expect(JSON.stringify(store.db.prepare("SELECT * FROM unlocks").all())).not.toContain(token);
    now += 5 * MINUTE;
    expect(store.isUnlocked(token, "tools")).toBe(false);
  });

  it("pekerjaan exec milik sesi yang menjalankannya, hilang saat logout", () => {
    const token = session();
    const other = session();
    store.rememberExecJob(token, "job-1");
    expect(store.ownsExecJob(token, "job-1")).toBe(true);
    expect(store.ownsExecJob(token, "job-2")).toBe(false);
    expect(store.ownsExecJob(other, "job-1")).toBe(false);
    store.deleteSession(token);
    expect(store.ownsExecJob(token, "job-1")).toBe(false);
    store.rememberExecJob(token, "job-3");
    expect(store.ownsExecJob(token, "job-3")).toBe(false);
  });

  it("daftar pengguna tanpa rahasia; menghapus pengguna menghapus sesi, bukaan, dan hitungannya", () => {
    now += MINUTE;
    store.upsertUser("budi", "hash", generateSecret());
    const [admin, budi] = store.listUsers();
    expect([admin, budi]).toEqual([
      { id: user().id, username: "admin", createdAt: new Date(START).toISOString() },
      { id: user("budi").id, username: "budi", createdAt: new Date(now).toISOString() },
    ]);
    const token = session("budi");
    store.unlock(token, "tools");
    store.rememberExecJob(token, "job-1");
    store.addCodeFailure(user("budi").id);
    store.deleteUser(user("budi").id);
    expect(store.listUsers().map((u) => u.username)).toEqual(["admin"]);
    expect(store.findSession(token)).toBeNull();
    for (const table of ["unlocks", "exec_jobs", "code_failures"])
      expect(store.db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get()).toEqual({ n: 0 });
  });
});
