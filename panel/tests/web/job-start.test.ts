import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { ApiError } from "../../web/src/api";
import { startProblem } from "../../web/src/lib/job-start";

const refused = (text: string) => new ApiError(424, text);

describe("startProblem", () => {
  it("jawaban yang hilang bukan bukti bahwa proses tidak dimulai", () => {
    for (const error of [
      new ApiError(0, "Tidak ada jawaban dari panel. Periksa koneksi Anda.", false, true),
      new ApiError(524, "Panel tidak menjawab (kode 524).", false, true),
      refused("agent tidak menjawab"),
    ]) {
      const problem = startProblem(error);
      expect(problem?.unsure).toBe(true);
      expect(problem?.message).toContain("Belum diketahui apakah proses sudah dimulai.");
      expect(problem?.message).toContain("Aktivitas › Proses");
    }
  });

  it("proses lain yang berjalan disebut dengan kata-kata panel, bukan nama jenisnya", () => {
    const problem = startProblem(refused("Pekerjaan lain sedang berjalan: backup-restore toko"));
    expect(problem?.unsure).toBe(false);
    expect(problem?.message).toBe(
      "Proses lain sedang berjalan: Pulihkan toko. Coba lagi setelah selesai.",
    );
    const text = (error: string) => startProblem(refused(error))?.message;
    expect(text("Pekerjaan lain sedang berjalan: runtime-add PHP 8.4")).toContain(
      ": Pasang runtime PHP 8.4.",
    );
    expect(text("Pekerjaan lain sedang berjalan: backup-now")).toContain(": Pencadangan.");
    expect(text("pekerjaan lain sedang dinyalakan; coba lagi")).toBe(
      "Proses lain baru saja dimulai. Coba lagi setelah selesai.",
    );
  });

  it("a job of another space is not named, and there is no link to a list that does not show it", () => {
    const problem = startProblem(refused("Server sedang mengerjakan hal lain; coba lagi nanti"));
    expect(problem).toMatchObject({ unsure: false, jobs: false });
    expect(problem?.message).toBe("Server sedang mengerjakan hal lain. Coba lagi nanti.");
  });

  it("penolakan lain dibiarkan apa adanya", () => {
    expect(startProblem(new ApiError(403, "Kode 2FA salah."))).toBeNull();
    expect(startProblem(new ApiError(423, "Terkunci", true))).toBeNull();
    expect(startProblem(refused("app sedang di-deploy; coba lagi nanti"))).toBeNull();
  });

  it("teks yang dikenali memang ditulis engine", () => {
    const source = readFileSync(new URL("../../../engine/lib/jobs.js", import.meta.url), "utf8");
    expect(source).toMatch(/`Pekerjaan lain sedang berjalan: \$\{/);
    expect(source).toContain('"Server sedang mengerjakan hal lain; coba lagi nanti"');
    expect(source).toContain('"pekerjaan lain sedang dinyalakan; coba lagi"');
  });
});
