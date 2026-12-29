import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  decryptFileWithKey,
  encryptFile,
  generateBackupKeys,
  parsePrivateKey,
  parsePublic,
} from "../../../engine/lib/backup-crypto.js";
import {
  checkPrivateKey,
  fileKeyFor,
  findPrivateKeys,
  generateKeys,
  KeyMismatchError,
  matchingKey,
  readBackupKey,
  sameKey,
  supportsX25519,
} from "../../web/src/lib/backup-key";

// Dicocokkan dengan kode engine yang sebenarnya: berkas dibuat encryptFile dan dibuka decryptFileWithKey.

let dir = "";
beforeEach(() => {
  dir = mkdtempSync(path.join(tmpdir(), "backup-key-"));
});
afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

const headerOf = (file: string) => readFileSync(file).subarray(0, 48).toString("base64");
async function encrypted(publicKey: string, content: string) {
  const plain = path.join(dir, "isi");
  const file = path.join(dir, "isi.spb");
  writeFileSync(plain, content);
  await encryptFile(plain, file, publicKey);
  return file;
}
async function opened(file: string, fileKey: string) {
  const out = path.join(dir, "terbuka");
  await decryptFileWithKey(file, out, Buffer.from(fileKey, "base64url"));
  return readFileSync(out, "utf8");
}
const failure = (promise: Promise<unknown>) =>
  promise.then(
    () => "berhasil",
    (error: unknown) => (error as Error).message,
  );

describe("generateKeys", () => {
  it("menghasilkan pasangan yang diterima engine", async () => {
    const { publicKey, privateKey } = await generateKeys();
    expect(() => parsePublic(publicKey)).not.toThrow();
    expect(parsePrivateKey(privateKey).publicKey).toBe(publicKey);
  });

  it("selalu membuat pasangan yang berbeda", async () => {
    expect((await generateKeys()).privateKey).not.toBe((await generateKeys()).privateKey);
  });
});

describe("fileKeyFor", () => {
  it("membuka berkas dari encryptFile, untuk kunci dari peramban dan dari engine", async () => {
    for (const keys of [await generateKeys(), generateBackupKeys()]) {
      const file = await encrypted(keys.publicKey, "data aplikasi");
      const fileKey = await fileKeyFor(keys.privateKey, keys.publicKey, headerOf(file));
      expect(fileKey).toMatch(/^[A-Za-z0-9_-]{43}$/);
      expect(await opened(file, fileKey)).toBe("data aplikasi");
    }
  });

  it("membuka cadangan lama yang dibekukan sebagai contoh di engine", async () => {
    const fixture = (name: string) =>
      path.join(import.meta.dirname, "../../../engine/test/fixtures/backup-v1", name);
    const text = (name: string) => readFileSync(fixture(name), "utf8");
    const file = fixture("sample.spb");
    const fileKey = await fileKeyFor(text("private.txt"), text("public.txt"), headerOf(file));
    expect(await opened(file, fileKey)).toBe(text("plain.txt"));
  });

  it("menghasilkan kunci yang hanya berlaku untuk berkas itu", async () => {
    const { privateKey, publicKey } = await generateKeys();
    const first = headerOf(await encrypted(publicKey, "satu"));
    const second = await encrypted(publicKey, "satu");
    const fileKey = await fileKeyFor(privateKey, publicKey, first);
    expect(await failure(opened(second, fileKey))).toMatch(/tidak dapat dibuka/);
  });

  it("menolak kepala berkas yang bukan cadangan", async () => {
    const { privateKey, publicKey } = await generateKeys();
    const good = Buffer.from(headerOf(await encrypted(publicKey, "x")), "base64");
    const headers = {
      "tanpa SPB1": Buffer.concat([Buffer.from("SPB2"), good.subarray(4)]),
      "47 byte": good.subarray(0, 47),
      "49 byte": Buffer.concat([good, Buffer.alloc(1)]),
      kosong: Buffer.alloc(0),
      "kunci sementara nol": Buffer.concat([
        good.subarray(0, 4),
        Buffer.alloc(32),
        good.subarray(36),
      ]),
    };
    for (const [what, header] of Object.entries(headers))
      expect(
        await failure(fileKeyFor(privateKey, publicKey, header.toString("base64"))),
        what,
      ).toMatch(/^Berkas cadangan ini rusak/);
    expect(await failure(fileKeyFor(privateKey, publicKey, "%%%"))).toMatch(/^Berkas cadangan ini/);
  });

  it("tidak pernah mengimpor kunci privat dalam bentuk yang dapat dibaca lagi", async () => {
    const keys = generateBackupKeys();
    const header = headerOf(await encrypted(keys.publicKey, "x"));
    const imported = vi.spyOn(crypto.subtle, "importKey");
    await fileKeyFor(keys.privateKey, keys.publicKey, header);
    const secrets = imported.mock.calls.filter(([, , , , usages]) => [...usages].length > 0);
    expect(secrets.length).toBeGreaterThan(0);
    for (const [, , , extractable] of secrets) expect(extractable).toBe(false);
  });
});

describe("kunci privat yang salah", () => {
  it("kunci milik pasangan lain ditolak, tanpa menyebut kuncinya", async () => {
    const server = generateBackupKeys();
    const other = generateBackupKeys();
    const header = headerOf(await encrypted(server.publicKey, "x"));
    // Started one by one: a rejection nobody waits for yet fails the whole run.
    for (const request of [
      () => checkPrivateKey(other.privateKey, server.publicKey),
      () => fileKeyFor(other.privateKey, server.publicKey, header),
    ]) {
      const message = await failure(request());
      expect(message).toMatch(/^Kunci privat tidak cocok/);
      expect(message).not.toContain(other.privateKey.slice(9, 20));
    }
  });

  it("dapat dibedakan dari kesalahan lain, supaya halaman dapat menunjukkan penyebabnya", async () => {
    const server = generateBackupKeys();
    const other = generateBackupKeys();
    await expect(checkPrivateKey(other.privateKey, server.publicKey)).rejects.toBeInstanceOf(
      KeyMismatchError,
    );
    await expect(checkPrivateKey("spb-priv-x", server.publicKey)).rejects.not.toBeInstanceOf(
      KeyMismatchError,
    );
  });

  it("kunci publik dengan bit sisa yang berbeda tetap dianggap sama", async () => {
    const { privateKey, publicKey } = generateBackupKeys();
    const last = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";
    const twin = publicKey.slice(0, -1) + last[last.indexOf(publicKey.slice(-1)) + 1];
    expect(() => parsePublic(twin)).not.toThrow();
    await expect(checkPrivateKey(privateKey, twin)).resolves.toBeUndefined();
  });

  it("kunci yang cocok diterima walau tersalin dengan spasi atau baris baru", async () => {
    const keys = generateBackupKeys();
    await expect(checkPrivateKey(` ${keys.privateKey}\n`, keys.publicKey)).resolves.toBeUndefined();
  });

  it("bentuk yang salah ditolak, tanpa menyebut isiannya", async () => {
    const { privateKey, publicKey } = generateBackupKeys();
    expect(await failure(checkPrivateKey("  ", publicKey))).toMatch(/^Masukkan kunci privat/);
    for (const text of [
      publicKey,
      privateKey.slice(0, -1),
      `${privateKey}A`,
      privateKey.slice(9),
      `${privateKey.slice(0, 30)}+${privateKey.slice(31)}`,
      `${privateKey.slice(0, 30)} ${privateKey.slice(30)}`,
    ]) {
      const message = await failure(checkPrivateKey(text, publicKey));
      expect(message).toMatch(/^Kunci privat harus/);
      expect(message).not.toContain(text.slice(9, 20));
    }
  });
});

describe("readBackupKey", () => {
  it("kunci privat: kunci publiknya sama dengan hitungan engine, dan kepemilikannya terbukti", async () => {
    for (let i = 0; i < 5; i++) {
      const { privateKey, publicKey } = generateBackupKeys();
      expect(await readBackupKey(` ${privateKey}\n`)).toEqual({ publicKey, proven: true });
    }
  });

  it("kunci publik: dipakai apa adanya, kepemilikannya tidak terbukti", async () => {
    const { publicKey } = generateBackupKeys();
    expect(await readBackupKey(`${publicKey}\n`)).toEqual({ publicKey, proven: false });
  });

  it("bentuk yang salah ditolak, tanpa menyebut isiannya", async () => {
    const { privateKey, publicKey } = generateBackupKeys();
    expect(await failure(readBackupKey(" "))).toMatch(/^Masukkan kunci/);
    for (const text of [
      privateKey.slice(0, -1),
      `${publicKey}A`,
      publicKey.slice(8),
      "kunci-lama-milik-saya",
    ]) {
      const message = await failure(readBackupKey(text));
      expect(message).toMatch(/^Kunci harus diawali/);
      expect(message).not.toContain(text.slice(9, 20));
    }
  });

  it("tanpa X25519 kunci publik tetap diterima; kunci privat ditolak dengan jalan keluarnya", async () => {
    const { privateKey, publicKey } = generateBackupKeys();
    vi.stubGlobal("crypto", {
      subtle: { importKey: () => Promise.reject(new DOMException("x", "NotSupportedError")) },
    });
    expect(await readBackupKey(publicKey)).toEqual({ publicKey, proven: false });
    expect(await failure(readBackupKey(privateKey))).toMatch(/^Peramban ini .*spb-pub-/);
    vi.stubGlobal("crypto", {});
    expect(await failure(readBackupKey(privateKey))).toMatch(/^Peramban ini .*spb-pub-/);
  });
});

describe("findPrivateKeys", () => {
  it("menemukan kunci di berkas unduhan dan di catatan yang memuat teks lain", () => {
    const { privateKey, publicKey } = generateBackupKeys();
    expect(findPrivateKeys(`${privateKey}\n`)).toEqual([privateKey]);
    expect(findPrivateKeys(`Shiplite\r\n${publicKey}\r\nkunci: ${privateKey}\r\n`)).toEqual([
      privateKey,
    ]);
  });

  it("semua kunci menurut urutan, masing-masing sekali", () => {
    const [first, second] = [generateBackupKeys().privateKey, generateBackupKeys().privateKey];
    expect(findPrivateKeys(`lama ${first}\nbaru ${second}\nlama ${first}`)).toEqual([
      first,
      second,
    ]);
  });

  it("kosong jika tidak ada kunci privat yang utuh", () => {
    const { privateKey, publicKey } = generateBackupKeys();
    for (const text of ["", publicKey, privateKey.slice(0, -1), `${privateKey}AAAA`])
      expect(findPrivateKeys(text)).toEqual([]);
  });
});

describe("matchingKey", () => {
  it("memilih kunci yang cocok dengan kunci yang aktif", async () => {
    const [old, active] = [generateBackupKeys(), generateBackupKeys()];
    const keys = [old.privateKey, active.privateKey];
    expect(await matchingKey(keys, active.publicKey)).toBe(active.privateKey);
  });

  it("tidak ada yang cocok: KeyMismatchError tanpa isi kunci", async () => {
    const [a, b, active] = [generateBackupKeys(), generateBackupKeys(), generateBackupKeys()];
    const attempt = matchingKey([a.privateKey, b.privateKey], active.publicKey);
    await expect(attempt).rejects.toBeInstanceOf(KeyMismatchError);
    expect(await failure(attempt)).not.toContain("spb-priv-");
  });
});

describe("sameKey", () => {
  it("membandingkan byte, bukan teks", () => {
    const { publicKey } = generateBackupKeys();
    const last = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";
    const twin = publicKey.slice(0, -1) + last[last.indexOf(publicKey.slice(-1)) + 1];
    expect(sameKey(publicKey, `${twin}\n`)).toBe(true);
    expect(sameKey(publicKey, generateBackupKeys().publicKey)).toBe(false);
    expect(sameKey(null, publicKey)).toBe(false);
  });
});

describe("supportsX25519", () => {
  it("true di sini; false tanpa WebCrypto atau tanpa X25519", async () => {
    expect(await supportsX25519()).toBe(true);
    vi.stubGlobal("crypto", {});
    expect(await supportsX25519()).toBe(false);
    vi.stubGlobal("crypto", {
      subtle: { generateKey: () => Promise.reject(new DOMException("", "NotSupportedError")) },
    });
    expect(await supportsX25519()).toBe(false);
  });
});
