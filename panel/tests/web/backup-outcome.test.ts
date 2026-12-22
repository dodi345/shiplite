import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { normalizeEndpoint } from "../../../engine/lib/backup.js";
import { ApiError } from "../../web/src/api";
import {
  answerLost,
  endpointHost,
  MAX_ERROR,
  restoreFailure,
  verifyFailure,
} from "../../web/src/lib/backup-outcome";

const source = (file: string) => readFileSync(new URL(`../../../${file}`, import.meta.url), "utf8");

describe("answerLost", () => {
  it("jawaban yang bukan dari panel tidak membuktikan apa pun", () => {
    expect(answerLost(new ApiError(0, "Tidak ada jawaban dari panel.", false, true))).toBe(true);
    expect(answerLost(new ApiError(524, "Panel tidak menjawab (kode 524).", false, true))).toBe(
      true,
    );
    expect(answerLost(new TypeError("x"))).toBe(true);
  });

  it("penolakan panel atau engine adalah bukti", () => {
    expect(answerLost(new ApiError(403, "Kode 2FA salah."))).toBe(false);
    expect(answerLost(new ApiError(424, "Penyimpanan menolak PUT (403 AccessDenied)"))).toBe(false);
    expect(answerLost(new ApiError(424, "agent menolak permintaan"))).toBe(false);
  });

  it("panel yang kehilangan agent tidak mengetahui hasilnya: semua pesan di src/agent.ts", () => {
    const texts = [...source("panel/src/agent.ts").matchAll(/new AgentError\("([^"]+)"\)/g)].map(
      ([, text]) => text as string,
    );
    expect(texts.length).toBeGreaterThanOrEqual(4);
    for (const text of texts) expect(answerLost(new ApiError(424, text)), text).toBe(true);
    // Kesalahan tak terduga di panel: permintaannya bisa saja sudah diteruskan.
    expect(answerLost(new ApiError(500, "Terjadi kesalahan di panel."))).toBe(true);
  });
});

describe("verifyFailure", () => {
  it("hanya kegagalan membuka yang mungkin berarti kunci lain", () => {
    expect(verifyFailure("tidak bisa dibuka: kunci privat salah, atau file rusak/diubah")).toBe(
      "closed",
    );
  });

  it("masalah pada isinya", () => {
    for (const text of [
      "cadangan bermasalah:\n  - data/app.db: checksum tidak cocok",
      "daftar isi backup rusak (manifest.json)",
      'isi backup milik app "kasir", bukan "toko-api"',
      "arsip berisi jenis berkas yang tidak diizinkan",
      "file backup terlalu pendek / rusak",
      "bukan file backup Shiplite (SPB1)",
    ])
      expect(verifyFailure(text), text).toBe("damaged");
  });

  it("selain itu pemeriksaannya tidak selesai; cadangannya belum tentu bermasalah", () => {
    for (const text of [
      null,
      "Penyimpanan tidak bisa dihubungi: fetch failed",
      "dihentikan sebelum selesai (server dimatikan atau layanannya dihentikan)",
      "melewati batas waktu",
      "pekerjaan terhenti tanpa hasil (server mati atau prosesnya dihentikan)",
    ])
      expect(verifyFailure(text)).toBe("unfinished");
  });
});

describe("restoreFailure", () => {
  it("data sudah diganti, aplikasinya belum sehat", () => {
    const text =
      "Health check gagal: 500\nData sudah dipulihkan, tapi toko-api belum sehat (sudo shiplite status toko-api).";
    expect(restoreFailure(text)).toEqual({ data: "replaced", appDown: true });
  });

  it("gagal di tengah: keadaan data dari baris terakhir engine", () => {
    const failed = (rest: string) => restoreFailure(`restore gagal: tar gagal: x\n${rest}`);
    expect(failed("Data tidak diubah; toko-api dinyalakan lagi.")).toEqual({
      data: "same",
      appDown: false,
    });
    expect(failed("Data lama dikembalikan.")).toEqual({ data: "same", appDown: false });
    expect(
      failed(
        "Data lama dikembalikan; tapi toko-api gagal dinyalakan lagi (sudo shiplite status toko-api).",
      ),
    ).toEqual({ data: "same", appDown: true });
    expect(
      failed(
        "Sebagian data lama TIDAK bisa dikembalikan (cek file *.sebelum-restore-* di /x); toko-api dinyalakan lagi.",
      ),
    ).toEqual({ data: "mixed", appDown: false });
  });

  it("gagal sebelum data disentuh", () => {
    for (const text of [
      "Penyimpanan tidak bisa dihubungi: fetch failed",
      "tidak bisa dibuka: kunci privat salah, atau file rusak/diubah",
      "backup rusak, restore dibatalkan:\n  - data/app.db: checksum tidak cocok",
    ])
      expect(restoreFailure(text), text).toEqual({ data: "same", appDown: false });
  });

  it("terputus, atau pesannya terpotong: tidak menebak", () => {
    for (const text of [
      null,
      "melewati batas waktu; aplikasi atau worker-nya mungkin berhenti",
      "dihentikan sebelum selesai (server dimatikan atau layanannya dihentikan)",
      "pekerjaan terhenti tanpa hasil (server mati atau prosesnya dihentikan)",
      `restore gagal: ${"x".repeat(MAX_ERROR)}`.slice(0, MAX_ERROR),
      "x".repeat(MAX_ERROR),
    ])
      expect(restoreFailure(text).data).toBe("unknown");
  });
});

it("teks yang dikenali memang ditulis engine", () => {
  const engine = ["backup.js", "backup-admin.js", "backup-crypto.js", "jobs.js"]
    .map((file) => source(`engine/lib/${file}`))
    .join("\n");
  for (const text of [
    "tidak bisa dibuka: ",
    "cadangan bermasalah:",
    "daftar isi backup rusak",
    "isi backup milik app",
    "arsip berisi ",
    "file backup terlalu pendek",
    "bukan file backup",
    "restore gagal: ",
    "Data sudah dipulihkan, tapi",
    "data tidak diubah",
    "data lama dikembalikan",
    "sebagian data lama TIDAK bisa dikembalikan",
    "gagal dinyalakan lagi",
    "melewati batas waktu",
    "dihentikan sebelum selesai",
    "pekerjaan terhenti tanpa hasil",
    `const MAX_ERROR = ${MAX_ERROR};`,
  ])
    expect(engine, text).toContain(text);
});

describe("endpointHost", () => {
  it("sama dengan alamat yang disimpan engine", () => {
    for (const text of [
      "0123456789ABCDEF0123456789abcdef",
      " https://0123456789abcdef0123456789abcdef.r2.cloudflarestorage.com// ",
      "https://S3.example.com:443/",
      "https://minio.example.com:9000",
    ])
      expect(endpointHost(text), text).toBe(new URL(normalizeEndpoint(text)).host);
  });

  it("null untuk alamat yang tidak dapat dibaca", () => {
    expect(endpointHost("bukan alamat")).toBeNull();
  });
});
