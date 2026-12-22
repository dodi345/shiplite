import { readdirSync, readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import type { JobView } from "../../web/src/api";
import { jobEnd, jobResult } from "../../web/src/lib/job-result";

const result = (
  type: string,
  error: string | null,
  { target = "kasir" as string | null, status = "failed" } = {},
) => jobResult({ type, target, status, error } as JobView);
const LIMIT = "melewati batas waktu";
const KILLED = "dihentikan sebelum selesai (server dimatikan atau layanannya dihentikan)";

it("selesai dan dihentikan pengguna", () => {
  expect(result("backup-now", null, { status: "ok" })).toEqual({
    tone: "ok",
    title: "Pencadangan kasir: selesai",
  });
  const stopped = result("app-exec", null, { status: "stopped" });
  expect(stopped).toMatchObject({ tone: "info", title: "Perintah di kasir: dihentikan" });
  expect(stopped.description).toContain("tidak dibatalkan");
});

it("log dan daftar memakai keadaan yang sama dengan notifikasinya", () => {
  const job = (type: string, status: string, error: string | null) =>
    ({ type, target: "kasir", status, error }) as JobView;
  const restored = job(
    "backup-restore",
    "failed",
    "Health check gagal\nData sudah dipulihkan, tapi kasir belum sehat (x).",
  );
  expect(jobEnd(restored)).toMatchObject({
    status: "warn",
    state: "Data telah dipulihkan, aplikasi belum sehat",
  });
  expect(jobEnd(job("app-exec", "ok", null))).toEqual({ status: "ok", state: "Selesai" });
  expect(jobEnd(job("app-exec", "stopped", null))).toMatchObject({
    status: "off",
    state: "Dihentikan",
  });
  for (const each of [
    restored,
    job("app-exec", "failed", "kode keluar 2"),
    job("dns-sync", "lost", null),
  ]) {
    const { state, description } = jobEnd(each);
    const toast = jobResult(each);
    expect(toast.title.toLowerCase()).toMatch(new RegExp(`: ${state.toLowerCase()}$`));
    expect(toast.description).toBe(description);
  }
});

describe("cadangan", () => {
  it("pemeriksaan: tidak selesai, tidak dapat dibuka, dan bermasalah dibedakan", () => {
    const title = (error: string | null, status?: string) =>
      result("backup-verify", error, { status }).title;
    expect(title("R2 tidak bisa dihubungi: x")).toBe("Periksa cadangan kasir: tidak selesai");
    expect(title(null, "lost")).toBe("Periksa cadangan kasir: tidak selesai");
    expect(title("tidak bisa dibuka: kunci privat salah")).toContain(
      ": cadangan tidak dapat dibuka",
    );
    expect(title("cadangan bermasalah:\n  - x")).toContain(": cadangan bermasalah");
  });

  it("pemulihan: menyebut keadaan datanya", () => {
    const title = (error: string) => result("backup-restore", error).title;
    expect(title("Health check gagal\nData sudah dipulihkan, tapi kasir belum sehat (x).")).toBe(
      "Pulihkan kasir: data telah dipulihkan, aplikasi belum sehat",
    );
    expect(title("restore gagal: x\nData lama dikembalikan.")).toBe(
      "Pulihkan kasir: tidak selesai, data tidak berubah",
    );
    expect(title("restore gagal: x\nSebagian data lama TIDAK bisa dikembalikan (y).")).toBe(
      "Pulihkan kasir: gagal di tengah",
    );
    expect(title(KILLED)).toBe("Pulihkan kasir: terhenti");
  });

  it("pencadangan semua aplikasi: hanya yang gagal yang disebut gagal", () => {
    const some = result("backup-now", "pencadangan gagal: kasir, blog; lihat log", {
      target: null,
    });
    expect(some).toMatchObject({ tone: "warn", title: "Pencadangan: gagal untuk kasir, blog" });
    expect(some.description).toContain("aplikasi lain");
    const many = result("backup-now", "pencadangan gagal: a, b, c, d; lihat log", { target: null });
    expect(many.title).toBe("Pencadangan: gagal untuk 4 aplikasi");
    expect(many.description).toContain("a, b, c, d");
    expect(result("backup-now", "pencadangan gagal: kasir; lihat log")).toMatchObject({
      tone: "bad",
      title: "Pencadangan kasir: gagal",
    });
  });
});

describe("pekerjaan lain", () => {
  it("perintah aplikasi yang sudah berjalan tidak disebut gagal begitu saja", () => {
    const title = (error: string) => result("app-exec", error).title;
    expect(title("kode keluar 2")).toBe("Perintah di kasir: berakhir dengan kode keluar 2");
    expect(title(LIMIT)).toBe("Perintah di kasir: dihentikan karena melewati batas waktu");
    expect(title("kehabisan memori (batas 300 MB)")).toBe(
      "Perintah di kasir: dihentikan karena kehabisan memori",
    );
    expect(result("app-exec", "kode keluar 2").description).toContain("tidak dibatalkan");
  });

  it("DNS yang diterapkan sebagian", () => {
    expect(
      result("dns-sync", "sebagian DNS tidak dapat diterapkan; lihat log", { target: null }),
    ).toMatchObject({ tone: "warn", title: "Sinkronkan DNS: tidak semua diterapkan" });
  });

  it("pembaruan runtime yang dikembalikan menyebut versi yang dipakai", () => {
    const back = result(
      "runtime-update",
      "Node 24.5.0 gagal di app kasir; dikembalikan ke 24.4.1",
      {
        target: "node 24",
      },
    );
    expect(back.title).toBe("Perbarui runtime node 24: dikembalikan ke 24.4.1");
    expect(back.description).toContain("Node 24.5.0 gagal dijalankan di kasir");
  });

  it("yang mungkin sudah berjalan sebagian: tidak selesai, dengan akibatnya", () => {
    const removed = result("app-remove", "caddy validate gagal: x");
    expect(removed).toMatchObject({ tone: "bad", title: "Hapus kasir: tidak selesai" });
    expect(removed.description).toMatch(/caddy validate gagal: x\. .*mungkin sudah berhenti/);
    const moved = result("dns-origin", "Cloudflare menolak: x", { target: null });
    expect(moved.title).toBe("Pindahkan domain ke server ini: tidak selesai");
    expect(moved.description).toContain("mungkin sudah dipindahkan");
    // Kunci authorized_keys baru diminta setelah layanan dan situsnya dihapus.
    const busy = "authorized_keys sedang diubah proses lain; coba lagi nanti";
    expect(result("app-remove", busy).title).toBe("Hapus kasir: tidak selesai");
    expect(result("runtime-remove", "EACCES: x", { target: "node 22" }).title).toContain(
      ": tidak selesai",
    );
  });

  it("terputus: hasilnya belum pasti, bukan gagal", () => {
    for (const [error, status] of [
      [LIMIT, "failed"],
      [KILLED, "failed"],
      ["pekerjaan terhenti tanpa hasil (server mati atau prosesnya dihentikan)", "lost"],
      [null, "lost"],
    ] as const) {
      const { tone, title, description } = result("app-remove", error, { status });
      expect({ tone, title }).toEqual({ tone: "warn", title: "Hapus kasir: terhenti" });
      expect(description).toContain("belum pasti");
    }
  });

  it("gagal hanya jika tidak ada yang berubah", () => {
    for (const [type, error] of [
      ["app-remove", 'app "kasir" belum terdaftar'],
      ["app-remove", "pekerjaan tidak dapat dinyalakan: kode 1"],
      ["backup-now", "pencadangan lain sedang berjalan"],
      ["backup-now", "pemulihan sedang berjalan; coba lagi nanti"],
      ["app-remove", "app sedang di-deploy; coba lagi nanti"],
      ["app-remove", "app sedang dikerjakan (restart); coba lagi nanti"],
      ["runtime-update", 'app "kasir" sedang di-deploy; coba lagi nanti'],
      ["dns-sync", "DNS otomatis belum diatur"],
      ["dns-origin", "server ini belum memiliki sertifikat untuk: blog.example.com"],
      ["runtime-add", "apt-get gagal"],
      ["runtime-update", "https://example.com/x tidak bisa diunduh (HTTP 503)"],
      ["runtime-remove", "Node 22 masih dipakai: kasir (aktif)"],
    ] as const) {
      expect(result(type, error).title, error).toMatch(/: gagal$/);
      expect(result(type, error).description).toContain(error);
    }
  });
});

it("teks yang dikenali memang ditulis engine", () => {
  const dir = new URL("../../../engine/lib/", import.meta.url);
  const engine = readdirSync(dir)
    .filter((file) => file.endsWith(".js"))
    .map((file) => readFileSync(new URL(file, dir), "utf8"))
    .join("\n")
    // Isian dalam teks: `kode keluar ${code}` → `kode keluar …`.
    .replace(/\$\{[^}]*\}/g, "…");
  for (const text of [
    "`pencadangan gagal: …; lihat log`",
    "`kode keluar …`",
    "`kehabisan memori (batas ",
    '"sebagian DNS tidak dapat diterapkan; lihat log"',
    "`… gagal di app …; dikembalikan ke …`",
    '" belum terdaftar`',
    "`pekerjaan tidak dapat dinyalakan: ",
    '"pencadangan lain sedang berjalan"',
    "sedang berjalan; coba lagi nanti",
    "`… sedang di-deploy; coba lagi nanti`",
    "`… sedang dikerjakan (…); coba lagi nanti`",
    '"authorized_keys sedang diubah proses lain; coba lagi nanti"',
    '"DNS otomatis belum diatur"',
    "`aplikasi ini memakai zona yang akan dipindahkan, tetapi belum di-deploy",
    "`server ini belum memiliki sertifikat untuk: ",
    " tidak bisa diunduh",
    " gagal diunduh: ",
    "; tidak dipasang`",
    " belum terpasang. Pasang: ",
    "tidak ada yang diubah, coba lagi`",
    " masih dipakai: ",
    " tidak terpasang`",
  ])
    expect(engine, text).toContain(text);
});
