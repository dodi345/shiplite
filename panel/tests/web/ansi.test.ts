import { expect, it } from "vitest";
import {
  addLog,
  EMPTY_LOG,
  type LogText,
  logLines,
  logText,
  MAX_CHARS,
  stripAnsi,
} from "../../web/src/lib/ansi";

const ESC = "\u001b";

it("kode warna, gerak kursor, tautan, dan judul terminal dibuang; teks lain utuh", () => {
  expect(stripAnsi(`${ESC}[1;32m✓ selesai${ESC}[0m dalam ${ESC}[38;5;12m2 dtk${ESC}[m`)).toBe(
    "✓ selesai dalam 2 dtk",
  );
  expect(stripAnsi(`${ESC}[2K${ESC}[1Gmigrasi${ESC}[?25h`)).toBe("migrasi");
  expect(stripAnsi(`${ESC}]0;judul\u0007a ${ESC}]8;;https://x.example.com${ESC}\\tautan`)).toBe(
    "a tautan",
  );
  expect(stripAnsi(`${ESC}(Bteks\u0008\u0007`)).toBe("teks");
  const plain = "Harga [10m] é 漢字 🚢\n\tarr[0] = {a: 1}\n";
  expect(stripAnsi(plain)).toBe(plain);
});

it("\\r progres hanya menyisakan tulisan terakhir di baris itu; CRLF tetap satu baris baru", () => {
  expect(stripAnsi("unduh 10%\runduh 50%\runduh 100%\nselesai")).toBe("unduh 100%\nselesai");
  expect(stripAnsi("a\r\nb\r\n")).toBe("a\nb\n");
  expect(stripAnsi("99%\r")).toBe("99%");
});

const read = (chunks: string[], maxLines?: number): LogText =>
  chunks.reduce((log, chunk) => addLog(log, chunk, { maxLines }), EMPTY_LOG);

it("potongan log disambung, juga jika terputus di tengah baris atau kode warna", () => {
  const log = read(["satu\ndu", `a\n${ESC}[3`, `1mtiga${ESC}[0m\nempat`]);
  expect(logLines(log)).toEqual(["satu", "dua", "tiga", "empat"]);
  expect(logText(log)).toBe("satu\ndua\ntiga\nempat");
  expect(logLines(read(["10%\r20%", "\r30%", "\nselesai\n"]))).toEqual(["30%", "selesai"]);
  expect(logLines(EMPTY_LOG)).toEqual([]);
});

it("hanya sejumlah baris terakhir yang disimpan, dan salinannya menyebut yang dibuang", () => {
  const log = read(["1\n2\n3\n", "4\n5"], 3);
  expect(logLines(log)).toEqual(["3", "4", "5"]);
  expect(log.dropped).toBe(true);
  expect(logText(log)).toBe("[Bagian awal log tidak disertakan]\n3\n4\n5");
  expect(read(["1\n2\n"], 3).dropped).toBe(false);
  const long = read([Array.from({ length: 20_000 }, (_, i) => `baris ${i}`).join("\n")]);
  expect(logLines(long)).toHaveLength(5_000);
  expect(logLines(long).at(-1)).toBe("baris 19999");
});

it("jumlah seluruh karakter dibatasi, bukan hanya jumlah baris", () => {
  const line = "x".repeat(1_000);
  const log = read(Array.from({ length: 80 }, () => `${line}\n`.repeat(65)));
  const size = logLines(log).reduce((sum, text) => sum + text.length + 1, 0);
  expect(size).toBeLessThanOrEqual(MAX_CHARS);
  expect(size).toBeGreaterThan(MAX_CHARS - 2_000);
  expect(log.dropped).toBe(true);
});

it("bagian yang sudah penuh tidak dibuat ulang saat log bertambah", () => {
  const before = read([Array.from({ length: 1_000 }, (_, i) => `baris ${i}\n`).join("")]);
  const after = addLog(before, "satu lagi\n");
  expect(before.blocks.length).toBeGreaterThan(2);
  expect(after.blocks.slice(0, 2)).toEqual(before.blocks.slice(0, 2));
  expect(after.blocks[0]).toBe(before.blocks[0]);
  expect(new Set(after.blocks.map(({ id }) => id)).size).toBe(after.blocks.length);
  expect(addLog(after, "")).toBe(after);
});

it("baris yang sangat panjang dipotong dari depan, dan potongannya disebut di baris itu", () => {
  const open = read(["x".repeat(60_000), "y".repeat(60_000), "z"]);
  const [line = ""] = logLines(open);
  expect(line.length).toBeLessThanOrEqual(20_100);
  expect(line).toMatch(/^\[awal baris dipotong\] y+z$/);
  // Bukan bagian awal log yang hilang.
  expect(open.dropped).toBe(false);
  expect(logText(open)).toBe(line);
  const closed = addLog(open, "\nberikutnya\n");
  expect(logLines(closed)).toEqual([line, "berikutnya"]);
  expect(logLines(read([`${"x".repeat(30_000)}\n`]))[0]).toMatch(/^\[awal baris dipotong\] x+$/);
  // Penanda kemajuan yang terus ditimpa tidak kehilangan apa pun.
  expect(logLines(read(["unduh 1%\r".repeat(5_000), "unduh 100%\n"]))).toEqual(["unduh 100%"]);
});

it("bagian tengah yang terlewat ditandai, dan baris yang terpotong di kedua sisinya dibuang", () => {
  const log = addLog(read(["satu\nseteng"]), "ah lain\ndua\n", { truncated: true });
  expect(logLines(log)).toEqual(["satu", "[Sebagian keluaran terlewat di sini]", "dua"]);
  expect(log.dropped).toBe(false);
  // Belum ada yang terbaca: yang hilang adalah bagian awalnya.
  const late = addLog(EMPTY_LOG, "ah lain\ndua\n", { truncated: true });
  expect(logLines(late)).toEqual(["dua"]);
  expect(late.dropped).toBe(true);
  // Satu baris yang lebih panjang daripada potongannya tetap tampil, sebagai baris yang dipotong.
  expect(logLines(addLog(EMPTY_LOG, "xxx", { truncated: true }))).toEqual([
    "[awal baris dipotong] xxx",
  ]);
});
