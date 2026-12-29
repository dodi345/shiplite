import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { normalizeEndpoint } from "../../../engine/lib/backup.js";
import { ApiError } from "../../web/src/api";
import {
  answerLost,
  appsDown,
  databaseChangeFailure,
  endpointHost,
  MAX_ERROR,
  restoreFailure,
  unfinishedChange,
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
    const texts = [
      ...source("panel/src/agent.ts").matchAll(/new (?:AgentError|NoAnswer)\("([^"]+)"\)/g),
    ].map(([, text]) => text as string);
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
      "arsip tidak dapat dibaca: unexpected end of file",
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

it("knows a damaged backup of a database by the words of the engine", () => {
  const engine = ["db-backup.js", "db-dump.js"]
    .map((file) => source(`engine/lib/${file}`))
    .join("\n");
  for (const text of [
    "cadangan bermasalah: checksum isi database tidak cocok",
    "arsip berisi data yang rusak atau bukan cadangan database",
    "berkas cadangan terlalu pendek atau rusak",
    "isi cadangan tidak lengkap: baris penutupnya tidak ada",
  ]) {
    expect(verifyFailure(text), text).toBe("damaged");
    expect(engine).toContain(text.replace(/^arsip berisi /, ""));
  }
});

describe("databaseChangeFailure", () => {
  const GOES_FORWARD =
    "Jalan kembali tidak dapat dicatat, dan daftar database masih memakai nilai yang baru, jadi perapian berikutnya memasang nilai yang baru di semua aplikasi, juga di toko-api yang tidak sehat dengannya.";
  const UNWRITABLE = "Belum selesai: .env aplikasi toko-api tidak dapat ditulis (EROFS).";
  const SICK = "toko-api: health check gagal: /health menjawab 500.";
  const NIGHTLY = "Dicoba lagi setiap malam.";
  /** Copied from engine/lib/db-switch.js, with example values. */
  const TEXTS = {
    forward: [
      `${SICK} Belum selesai: daftar database belum dapat dikembalikan (ENOSPC). ${GOES_FORWARD}`,
      `${SICK} Aplikasi ini tidak sehat, dan nilai lama belum dapat dikembalikan. Daftar database memakai nilai yang baru. Belum selesai: kata sandi lama belum dapat dipasang lagi (server menolak). ${GOES_FORWARD}`,
    ],
    mixed: [
      `${SICK} Aplikasi ini tidak sehat, dan nilai lama belum dapat dikembalikan. Daftar database memakai nilai yang baru. Belum selesai: kata sandi lama belum dapat dipasang lagi (server menolak). ${NIGHTLY}`,
      `kasir: tidak menyala. Nilai lama dikembalikan, kasir sehat lagi. ${UNWRITABLE} Aplikasi itu masih memakai nilai yang baru, jadi database baru tetap disimpan. ${NIGHTLY}`,
      `kasir: tidak menyala. Nilai lama dikembalikan, kasir sehat lagi. ${UNWRITABLE} Aplikasi itu masih memakai nilai yang baru, jadi belum dapat masuk ke database. ${NIGHTLY}`,
      ".env aplikasi toko-api tidak dapat ditulis (EROFS). Aplikasi itu masih memakai nilai yang lama; yang lain sudah memakai nilai yang baru.",
      `disk penuh. ${UNWRITABLE} Aplikasi itu tetap berjalan dengan nilai lama sampai dimulai ulang. ${NIGHTLY}`,
      `${SICK} Nilai lama dikembalikan, toko-api sehat lagi. Belum selesai: daftar database belum dapat dikembalikan (ENOSPC). ${NIGHTLY}`,
    ],
    same: [
      "ditolak. Semua aplikasi tetap memakai nilai lama.",
      `${SICK} Nilai lama dikembalikan, toko-api sehat lagi.`,
      `${SICK} Nilai lama dikembalikan, tapi toko-api tetap tidak sehat: EACCES.`,
      `${SICK} Nilai lama dikembalikan, toko-api sehat lagi. Aplikasi lain yang belum sehat setelah kembali: kasir: tidak menyala.`,
      ".env aplikasi toko-api tidak dapat ditulis (EROFS); tidak ada yang diganti",
      "toko: cadangan tidak dapat diunduh",
    ],
  };

  it.each(Object.entries(TEXTS))("%s: by the words of the engine", (kind, texts) => {
    for (const text of texts)
      expect(databaseChangeFailure(text), text).toBe(kind === "same" ? "same" : "mixed");
  });

  it("cut off, or without its end: unknown", () => {
    for (const text of [null, "melewati batas waktu", "x".repeat(MAX_ERROR)])
      expect(databaseChangeFailure(text)).toBe("unknown");
  });

  it("says which app to look at, and never to try again by hand", () => {
    for (const text of [...TEXTS.forward, ...TEXTS.mixed]) {
      expect(unfinishedChange(text), text).not.toMatch(/coba lagi|mencoba lagi/i);
      expect(unfinishedChange(text), text).toContain("setiap malam");
    }
    for (const text of [...TEXTS.forward, ...TEXTS.mixed.slice(0, 5)])
      expect(unfinishedChange(text), text).toContain("Periksa aplikasi toko-api");
    expect(unfinishedChange(TEXTS.forward[0] ?? "")).toContain(
      "memasang nilai yang baru di semua aplikasi",
    );
    expect(
      unfinishedChange("Belum selesai: daftar database belum dapat dikembalikan (ENOSPC)."),
    ).toContain("Periksa aplikasi yang memakai database ini");
  });

  it("names the apps that are down although everything is back", () => {
    expect(TEXTS.same.map((text) => appsDown(text))).toEqual([
      [],
      [],
      ["toko-api"],
      ["kasir"],
      [],
      [],
    ]);
    const both = `${SICK} Nilai lama dikembalikan, tapi toko-api tetap tidak sehat: EACCES. Aplikasi lain yang belum sehat setelah kembali: kasir: tidak menyala; blog-2: unit: gagal.`;
    expect(appsDown(both)).toEqual(["toko-api", "kasir", "blog-2"]);
  });

  it("the engine still writes these texts", () => {
    const engine = source("engine/lib/db-switch.js");
    for (const text of [
      "Jalan kembali tidak dapat dicatat, dan daftar database masih memakai nilai yang baru, jadi perapian berikutnya memasang nilai yang baru di semua aplikasi, juga di ",
      " yang tidak sehat dengannya.",
      "Aplikasi ini tidak sehat, dan nilai lama belum dapat dikembalikan. Daftar database memakai nilai yang baru.",
      " Aplikasi itu masih memakai nilai yang baru, jadi ",
      '"belum dapat masuk ke database" : "database baru tetap disimpan"',
      "Aplikasi itu masih memakai nilai yang lama; yang lain sudah memakai nilai yang baru.",
      "Aplikasi itu tetap berjalan dengan nilai lama sampai dimulai ulang.",
      "Belum selesai: ",
      "Dicoba lagi setiap malam.",
      "daftar database belum dapat dikembalikan (",
      "kata sandi lama belum dapat dipasang lagi (",
      " tidak dapat ditulis (",
      "Semua aplikasi tetap memakai nilai lama.",
      " Nilai lama dikembalikan, tetapi ",
      " tetap tidak sehat: ",
      " sehat lagi.",
      " Aplikasi lain yang belum sehat setelah kembali: ",
      "; tidak ada yang diganti",
    ])
      expect(engine, text).toContain(text);
  });
});

it("teks yang dikenali memang ditulis engine", () => {
  const engine = ["backup.js", "backup-admin.js", "backup-crypto.js", "jobs.js"]
    .map((file) => source(`engine/lib/${file}`))
    .join("\n");
  for (const text of [
    "tidak dapat dibuka: ",
    "cadangan bermasalah:",
    "daftar isi backup rusak",
    "isi backup milik aplikasi",
    "arsip berisi ",
    "arsip tidak dapat dibaca: ",
    "file backup terlalu pendek",
    "bukan file backup",
    "restore gagal: ",
    "Data sudah dipulihkan, tetapi",
    "data tidak diubah",
    "data lama dikembalikan",
    "sebagian data lama TIDAK dapat dikembalikan",
    "gagal dinyalakan lagi",
    "melewati batas waktu",
    "dihentikan sebelum selesai",
    "pekerjaan terhenti tanpa hasil",
    `const MAX_ERROR = ${MAX_ERROR};`,
  ])
    expect(engine, text).toContain(text);
});

it("reads the wording of older engines and that of this one the same", () => {
  const now = (text: string) =>
    text
      .replace(/\bbisa\b/g, "dapat")
      .replace(/\btapi\b/g, "tetapi")
      .replace(/\bapp\b/g, "aplikasi");
  for (const text of [
    "tidak bisa dibuka: kunci privat salah, atau file rusak/diubah",
    'isi backup milik app "kasir", bukan "toko-api"',
  ])
    expect(verifyFailure(now(text)), text).toBe(verifyFailure(text));
  for (const text of [
    "Health check gagal: 500\nData sudah dipulihkan, tapi toko-api belum sehat (sudo shiplite status toko-api).",
    "restore gagal: EIO\nSebagian data lama TIDAK bisa dikembalikan",
  ]) {
    expect(restoreFailure(now(text)), text).toEqual(restoreFailure(text));
    expect(restoreFailure(text).data, text).not.toBe("unknown");
  }
  const sick =
    "kasir: tidak menyala. Nilai lama dikembalikan, tapi kasir tetap tidak sehat: EACCES.";
  expect(appsDown(now(sick))).toEqual(["kasir"]);
  expect(appsDown(sick)).toEqual(["kasir"]);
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
