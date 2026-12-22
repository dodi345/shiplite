import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { JobType } from "../../web/src/api";
import {
  ago,
  bytes,
  followed,
  jobTitle,
  langLabel,
  sentence,
  uptimeText,
} from "../../web/src/format";

beforeEach(() => void vi.useFakeTimers({ now: Date.parse("2026-12-22T10:00:00.000Z") }));
afterEach(() => void vi.useRealTimers());

it("judul setiap jenis pekerjaan, dengan dan tanpa target", () => {
  const titles: [JobType, string | null, string][] = [
    ["app-remove", "toko", "Hapus toko"],
    ["app-exec", "toko", "Perintah di toko"],
    ["dns-sync", null, "Sinkronkan DNS"],
    ["dns-sync", "toko", "Sinkronkan DNS toko"],
    ["dns-origin", null, "Pindahkan domain ke server ini"],
    ["backup-now", null, "Pencadangan"],
    ["backup-now", "toko", "Pencadangan toko"],
    ["backup-verify", "toko", "Periksa cadangan toko"],
    ["backup-restore", "toko", "Pulihkan toko"],
    ["runtime-add", null, "Pasang runtime"],
    ["runtime-update", null, "Perbarui runtime"],
    ["runtime-remove", null, "Hapus runtime"],
  ];
  for (const [type, target, title] of titles) expect(jobTitle({ type, target })).toBe(title);
});

it("jenis pekerjaan dari versi Shiplite yang lebih baru tetap punya judul", () => {
  expect(jobTitle({ type: "baru" as JobType, target: null })).toBe("Proses baru");
});

it("waktu, ukuran, dan persentase memakai bahasa dan koma Indonesia", () => {
  expect(ago("2026-12-22T09:59:30.000Z")).toBe("baru saja");
  expect(ago("2026-12-22T09:55:00.000Z")).toBe("5 menit yang lalu");
  expect(ago("2026-12-22T08:00:00.000Z")).toBe("2 jam yang lalu");
  expect(ago("2026-12-19T08:00:00.000Z")).toBe("3 hari yang lalu");
  expect(bytes(4.2 * 1024 ** 2)).toBe("4,2 MB");
  expect(bytes(148 * 1024 ** 2)).toBe("148 MB");
  expect(uptimeText(0.9994)).toBe("99,9%");
});

it("bahasa aplikasi dengan versinya; engine tanpa kolom runtime hanya nama bahasanya", () => {
  const label = (type: string | null, lang?: string, version?: string) =>
    langLabel({ type, runtime: lang === undefined ? null : { lang, version: version ?? null } });
  expect(label("php", "php", "8.6")).toBe("PHP 8.6");
  expect(label("node", "node", "24")).toBe("Node 24");
  expect(label("python")).toBe("Python");
  expect(langLabel({ type: "node" })).toBe("Node");
  expect(label("binary")).toBe("Program");
  expect(label("static")).toBe("Situs statis");
  expect(label(null)).toBe("Belum diketahui");
});

it("pesan engine yang disambung kalimat lain selalu diakhiri tanda baca", () => {
  expect(sentence("Health check gagal: menjawab 500 ")).toBe("Health check gagal: menjawab 500.");
  expect(sentence("Penyimpanan menolak.")).toBe("Penyimpanan menolak.");
  expect(sentence("lihat log…")).toBe("lihat log…");
  expect(sentence(null)).toBe("Tidak ada keterangan.");
});

it("programs are named by their language when it is known", () => {
  const program = { type: "binary", runtime: null };
  expect(langLabel({ ...program, language: "rust" })).toBe("Rust");
  expect(langLabel({ ...program, language: "other" })).toBe("Program lain");
  expect(langLabel(program)).toBe("Program");
  expect(langLabel({ ...program, language: "zig" })).toBe("Program");
  expect(
    langLabel({ type: "php", language: "php", runtime: { lang: "php", version: "8.6" } }),
  ).toBe("PHP 8.6");
  expect(langLabel({ type: null, language: "go" })).toBe("Belum diketahui");
});

it("a command or an address at the end stays exact, also when more words follow", () => {
  const command = "app belum siap. Pasang: sudo shiplite runtime add node 24";
  const address = "App dapat dihapus di https://github.com/settings/apps/shiplite-a1";
  const ownLine = "ganti dari terminal:\nsudo shiplite register toko --rotate-key";
  for (const text of [command, address, ownLine]) {
    expect(sentence(text)).toBe(text);
    expect(followed(text, "Mencoba lagi…")).toBe(`${text}\nMencoba lagi…`);
  }
  // The command is not at the end.
  expect(sentence(`${ownLine}\nlalu coba lagi`)).toBe(`${ownLine}\nlalu coba lagi.`);
  expect(followed("GitHub tidak menjawab", "Mencoba lagi…")).toBe(
    "GitHub tidak menjawab. Mencoba lagi…",
  );
});
