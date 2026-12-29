import { readdirSync, readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import type { JobView } from "../../web/src/api";
import { hasNotes, jobEnd, jobResult } from "../../web/src/lib/job-result";

const result = (
  type: string,
  error: string | null,
  { target = "kasir" as string | null, status = "failed" } = {},
) => jobResult({ type, target, status, error } as JobView);
const LIMIT = "melewati batas waktu";
const STOPPED_BY_FREEZE = "dihentikan karena ruang dibekukan";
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
    expect(some.description).toContain("Cadangan lain");
    const many = result("backup-now", "pencadangan gagal: a, b, c, d; lihat log", { target: null });
    expect(many.title).toBe("Pencadangan: 4 cadangan gagal");
    expect(many.description).toContain("a, b, c, d");
    expect(result("backup-now", "pencadangan gagal: kasir; lihat log")).toMatchObject({
      tone: "bad",
      title: "Pencadangan kasir: gagal",
    });
  });
});

describe("a database that gets another connection", () => {
  it.each(["db-restore", "db-import", "db-switch", "db-password"])(
    "%s: says which one the apps use",
    (type) => {
      const of = (error: string | null, status?: string) => result(type, error, { status });
      expect(of("toko-api: health check gagal").title).toMatch(
        /: tidak selesai, .* tidak berubah$/,
      );
      const mixed = of(
        "kasir: tidak menyala. Nilai lama dikembalikan, kasir sehat lagi. Belum selesai: .env aplikasi toko-api tidak dapat ditulis (EROFS). Aplikasi itu masih memakai nilai yang baru, jadi database baru tetap disimpan. Dicoba lagi setiap malam.",
      );
      expect(mixed.title).toMatch(/: belum selesai$/);
      expect(mixed.description).toContain("Periksa aplikasi toko-api");
      expect(mixed.description).not.toMatch(/mencoba lagi/);
      expect(of(KILLED)).toMatchObject({ tone: "warn" });
      expect(of(null, "lost").title).toMatch(/: terhenti$/);
      // The engine finishes it or takes it back after it was cut off, and says where to look.
      const hint =
        "Periksa halaman Database: pekerjaan ini mungkin sudah diselesaikan atau dibatalkan oleh Shiplite";
      for (const cut of ["melewati batas waktu", KILLED]) {
        const { title, description } = of(`${cut}. ${hint}`);
        expect(title).toMatch(/: terhenti$/);
        expect(description).toBe(`${hint}.`);
      }
    },
  );
});

it("what did not change fits the job", () => {
  const title = (type: string) => result(type, "ditolak").title;
  expect(title("db-switch")).toMatch(/: tidak selesai, database yang dipakai tidak berubah$/);
  expect(title("db-password")).toMatch(/: tidak selesai, kata sandi tidak berubah$/);
  // The target can be an existing database that is partly filled now, so only the one in use is named.
  expect(title("db-restore")).toMatch(
    /: tidak selesai, database yang dipakai aplikasi tidak berubah$/,
  );
  const down = result(
    "db-switch",
    "kasir: tidak menyala. Nilai lama dikembalikan, tapi kasir tetap tidak sehat: EACCES.",
  );
  expect(down.title).toMatch(/: tidak selesai, kasir belum sehat$/);
  expect(down.description).toContain("Nilai lama dikembalikan");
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
    const now = "Node 24.5.0 gagal di aplikasi kasir; dikembalikan ke 24.4.1";
    expect(result("runtime-update", now, { target: "node 24" })).toEqual(back);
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

  it("work on a space that was cut off: the engine says whether something was deleted", () => {
    const started =
      "Penghapusan sudah dimulai, jadi sebagian data mungkin sudah dihapus. Hapus ruang ini sekali lagi untuk menyelesaikannya.";
    const lost = "pekerjaan terhenti tanpa hasil (server mati atau prosesnya dihentikan)";
    for (const [type, error, status] of [
      ["space-remove", `${LIMIT}. ${started}`, "failed"],
      ["space-freeze", `${KILLED}. ${started}`, "failed"],
      ["space-unfreeze", `${lost}. ${started}`, "lost"],
    ] as const)
      expect(result(type, error, { status, target: "Toko Budi" })).toMatchObject({
        tone: "warn",
        title: expect.stringMatching(/: terhenti$/),
        description: started,
      });
    // Without that sentence nothing is known.
    for (const error of [LIMIT, KILLED, lost, null])
      expect(result("space-remove", error, { status: "lost" }).description).toContain(
        "belum pasti",
      );
    // An ordinary failure of such a job is shown as the engine tells it.
    expect(
      result("space-remove", "Cadangan terakhir gagal. Tidak ada yang dihapus.").description,
    ).toBe("Cadangan terakhir gagal. Tidak ada yang dihapus.");
  });

  it("a command stopped by a freeze is not an error of the command", () => {
    const { tone, title, description } = result("app-exec", STOPPED_BY_FREEZE);
    expect({ tone, title }).toEqual({
      tone: "info",
      title: "Perintah di kasir: dihentikan karena ruang dibekukan",
    });
    expect(description).toContain("tidak dibatalkan");
    const job = { type: "app-exec", target: "kasir", status: "failed", error: STOPPED_BY_FREEZE };
    expect(jobEnd(job as JobView).status).toBe("off");
  });

  it("gagal hanya jika tidak ada yang berubah", () => {
    for (const [type, error] of [
      ["app-remove", 'app "kasir" belum terdaftar'],
      ["app-remove", 'aplikasi "kasir" belum terdaftar'],
      ["app-remove", "pekerjaan tidak dapat dinyalakan: kode 1"],
      ["backup-now", "pencadangan lain sedang berjalan"],
      ["backup-now", "pemulihan sedang berjalan; coba lagi nanti"],
      ["app-remove", "app sedang di-deploy; coba lagi nanti"],
      ["app-remove", "aplikasi sedang di-deploy; coba lagi nanti"],
      ["app-remove", "app sedang dikerjakan (restart); coba lagi nanti"],
      ["runtime-update", 'app "kasir" sedang di-deploy; coba lagi nanti'],
      ["dns-sync", "DNS otomatis belum diatur"],
      ["dns-origin", "server ini belum memiliki sertifikat untuk: blog.example.com"],
      ["runtime-add", "apt-get gagal"],
      ["runtime-update", "https://example.com/x tidak bisa diunduh (HTTP 503)"],
      ["runtime-update", "https://example.com/x tidak dapat diunduh (HTTP 503)"],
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
    '"melewati batas waktu"',
    '"dihentikan sebelum selesai (server dimatikan atau layanannya dihentikan)"',
    "`pekerjaan terhenti tanpa hasil (server mati atau prosesnya dihentikan)…`",
    "function cutOffHint(",
    '"dihentikan karena ruang dibekukan"',
    "`kode keluar …`",
    "`kehabisan memori (batas ",
    '"sebagian DNS tidak dapat diterapkan; lihat log"',
    "`… gagal di aplikasi …; dikembalikan ke …`",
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
    " tidak dapat diunduh",
    " gagal diunduh: ",
    "; tidak dipasang`",
    " belum terpasang. Pasang: ",
    "tidak ada yang diubah, coba lagi`",
    " masih dipakai: ",
    " tidak terpasang`",
  ])
    expect(engine, text).toContain(text);
});

describe("github-setup", () => {
  it("names the work and says that repeating is safe, once", () => {
    const refused = result("github-setup", 'repositori contoh/toko sudah dipakai aplikasi "kasir"');
    expect(refused).toMatchObject({ title: "Siapkan repositori kasir: tidak selesai" });
    expect(refused.description).toContain("aman diulang");
    const temporary =
      "GitHub tidak menjawab. Aman dijalankan lagi: yang sudah selesai tidak digandakan";
    expect(result("github-setup", temporary).description).toBe(`${temporary}.`);
    expect(result("github-setup", null, { status: "lost" }).description).toContain("aman diulang");
  });
});

describe("jobs that end well with something left to do", () => {
  const NOTE =
    "! Secret DEPLOY_* di contoh/toko tidak dapat dihapus: GitHub belum dihubungkan. Hapus di GitHub: Settings → Secrets and variables → Actions.";
  const job = (type: string, status = "ok") =>
    ({ type, target: "kasir", status, error: null }) as JobView;

  it("removing an app without GitHub does not claim to be complete", () => {
    const { tone, title, description } = jobResult(job("app-remove"), `✓ Dihapus\n${NOTE}\n`);
    expect(tone).toBe("warn");
    expect(title).toContain("selesai, dengan catatan");
    expect(description).toBe(NOTE.slice(2));
    expect(jobEnd(job("app-remove"), NOTE)).toMatchObject({ status: "warn" });
    // Nothing to say, or the log could not be read.
    expect(jobResult(job("app-remove"), "✓ Dihapus\n").tone).toBe("ok");
    expect(jobResult(job("app-remove")).tone).toBe("ok");
  });

  it("only jobs of the engine count: the output of a command may contain anything", () => {
    expect(hasNotes(job("app-exec"))).toBe(false);
    expect(jobResult(job("app-exec"), NOTE).tone).toBe("ok");
    const source = readFileSync(new URL("../../../engine/lib/jobs.js", import.meta.url), "utf8");
    expect(source).toContain("! Secret");
  });
});

describe("database jobs", () => {
  const job = (type: JobView["type"], extra: Partial<JobView> = {}): JobView => ({
    id: "20261224100000-000001",
    type,
    target: "toko",
    actor: "admin",
    startedAt: "2026-12-24T10:00:00.000Z",
    finishedAt: null,
    status: "failed",
    error: "penyimpanan menolak",
    ...extra,
  });

  it("a backup that failed changed nothing", () => {
    expect(jobResult(job("db-backup"))).toEqual({
      tone: "bad",
      title: "Cadangkan database toko: gagal",
      description: "penyimpanan menolak.",
    });
  });

  it("reads a failed check like that of an app", () => {
    expect(jobResult(job("db-verify", { error: "tidak bisa dibuka: kunci salah" }))).toMatchObject({
      tone: "bad",
      title: "Periksa cadangan database toko: cadangan tidak dapat dibuka",
    });
  });

  it.each(["db-backup", "db-restore", "db-import", "db-switch", "db-password"] as const)(
    "says what may have happened when %s was cut off",
    (type) => {
      const { tone, description } = jobResult(job(type, { status: "lost", error: null }));
      expect(tone).toBe("warn");
      expect(description).toContain("Hasilnya belum pasti.");
      expect(description).toContain("atabase");
    },
  );
});
