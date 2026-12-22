import { afterEach, expect, it, vi } from "vitest";
import { getJobLog, restartApp, unlockApp } from "../../web/src/api";
import * as unlocks from "../../web/src/lib/unlock";

const answer = (status: number, body: object) =>
  vi.stubGlobal("fetch", async () => new Response(JSON.stringify(body), { status }));
afterEach(() => {
  unlocks.clear();
  vi.unstubAllGlobals();
});

it("log perintah yang ditolak karena terkunci menandai aplikasinya terkunci lagi", async () => {
  unlocks.opened("toko");
  answer(423, { error: "Terkunci.", locked: true });
  const job = { id: "20261222120000-aaa111", target: "toko" };
  await expect(getJobLog(job, 0)).rejects.toMatchObject({ status: 423, locked: true });
  expect(unlocks.isOpen("toko")).toBe(false);
});

it("kode yang diterima setelah keluar tidak membuka aplikasi", async () => {
  answer(200, { until: "" });
  const request = unlockApp("toko", "123456");
  unlocks.clear();
  await request;
  expect(unlocks.isOpen("toko")).toBe(false);
});

it("koneksi yang putus dibedakan dari penolakan panel: hanya yang pertama mungkin tetap berjalan", async () => {
  const dropped = () =>
    restartApp("panel").then(
      () => "berhasil",
      (error: { dropped: boolean }) => error.dropped,
    );
  answer(502, { error: "gagal dimulai ulang" });
  expect(await dropped()).toBe(false);
  // Jawaban proxy di depan panel yang sedang mati: bukan JSON.
  vi.stubGlobal("fetch", async () => new Response("<html>Bad gateway</html>", { status: 502 }));
  expect(await dropped()).toBe(true);
  vi.stubGlobal("fetch", async () => {
    throw new TypeError("Failed to fetch");
  });
  expect(await dropped()).toBe(true);
});
