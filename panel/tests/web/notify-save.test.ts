import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { Notifications } from "../../web/src/api";
import { followSave, saveNotice } from "../../web/src/lib/notify-save";

const OLD = "2026-12-22T01:00:00.000Z";
const NEW = "2026-12-22T02:00:00.000Z";
type Save = Notifications["lastSave"];
const answer = (lastSave: Save) =>
  ({
    telegram: "off",
    discord: "off",
    heartbeat: false,
    startedAt: OLD,
    lastSave,
    summaryTime: "08:00",
    timezone: "Asia/Jakarta",
  }) satisfies Notifications;

beforeEach(() => void vi.useFakeTimers());
afterEach(() => void vi.useRealTimers());

/** `reads` dijawab berurutan, yang terakhir berulang; null = koneksi putus. `waitMs` = lama tunggu panel. */
async function follow(reads: (Save | "putus")[], waitMs = 90_000, previousAt: string | null = OLD) {
  let calls = 0;
  const read = async () => {
    const next = reads[Math.min(calls, reads.length - 1)] as Save | "putus";
    calls += 1;
    if (next === "putus") throw new Error("putus");
    return answer(next);
  };
  const result = followSave(previousAt, {
    read,
    wait: () => new Promise((resolve) => setTimeout(resolve, waitMs)),
  });
  await vi.advanceTimersByTimeAsync(waitMs + 10_000);
  return { result: await result, calls };
}

it("koneksi putus dan hasil yang masih pending bukan kegagalan; ditunggu sampai tersimpan", async () => {
  const { result, calls } = await follow([
    { at: NEW, state: "pending", error: null },
    "putus",
    "putus",
    { at: NEW, state: "applied", error: null },
  ]);
  expect(result).toEqual({ state: "saved", error: null });
  expect(calls).toBe(4);
});

it("nilai yang dikembalikan engine: gagal dengan alasannya", async () => {
  const { result, calls } = await follow([
    "putus",
    { at: NEW, state: "failed", error: "Ditolak." },
  ]);
  expect(result).toEqual({ state: "failed", error: "Ditolak." });
  // Panel dapat menolak tanpa pernah dimulai ulang: tidak menunggu 90 detik.
  expect(calls).toBe(2);
});

it("catatan simpan masih yang lama atau tidak ada: permintaan tidak pernah sampai", async () => {
  const old = await follow(["putus", { at: OLD, state: "applied", error: null }]);
  expect(old.result.state).toBe("unsent");
  expect((await follow([null], 90_000, null)).result.state).toBe("unsent");
});

it("panel tidak kembali dalam waktu tunggu: tidak diketahui, bukan gagal", async () => {
  const { result } = await follow(["putus"], 9_000);
  expect(result).toEqual({ state: "unknown", error: null });
});

// ---- Yang ditampilkan -------------------------------------------------------------------------

const NOW = Date.parse("2026-12-22T02:01:00.000Z");
const oldFailure: Save = { at: OLD, state: "failed", error: "Lama." };
const mine = (state: "failed" | "unsent" | "unknown" | "saved", error: string | null = null) => ({
  state,
  error,
  previousAt: OLD,
});

it("hasil simpan yang baru tidak tertutup kegagalan lama", () => {
  expect(saveNotice(mine("unsent"), oldFailure, NOW)).toEqual({ state: "unsent" });
  expect(saveNotice(mine("unknown"), oldFailure, NOW)).toEqual({ state: "unknown" });
  expect(saveNotice(mine("saved"), oldFailure, NOW)).toBeNull();
});

it("kegagalan yang baru saja terjadi tampil walau catatannya belum dapat dimuat ulang", () => {
  expect(saveNotice(mine("failed", "Ditolak."), null, NOW)).toEqual({
    state: "failed",
    at: null,
    error: "Ditolak.",
  });
});

it("hasil yang tidak diketahui diganti begitu catatannya terbaca", () => {
  const applied: Save = { at: NEW, state: "applied", error: null };
  expect(saveNotice(mine("unknown"), applied, NOW)).toBeNull();
  const failed: Save = { at: NEW, state: "failed", error: "Ditolak." };
  expect(saveNotice(mine("unknown"), failed, NOW)).toEqual({
    state: "failed",
    at: NEW,
    error: "Ditolak.",
  });
});

it("diterapkan lalu dikembalikan: kegagalan yang tercatat kemudian tetap tampil", () => {
  const applied: Save = { at: NEW, state: "applied", error: null };
  expect(saveNotice(mine("saved"), applied, NOW)).toBeNull();
  const failed: Save = { at: NEW, state: "failed", error: "Nilai lama telah dikembalikan." };
  expect(saveNotice(mine("saved"), failed, NOW)).toEqual({
    state: "failed",
    at: NEW,
    error: "Nilai lama telah dikembalikan.",
  });
});

it("tanpa simpan dari halaman ini: yang tertunda dan yang gagal dalam 24 jam terakhir", () => {
  expect(saveNotice(null, null, NOW)).toBeNull();
  expect(saveNotice(null, { at: NEW, state: "pending", error: null }, NOW)).toEqual({
    state: "pending",
  });
  expect(saveNotice(null, oldFailure, NOW)).toMatchObject({ state: "failed", at: OLD });
  expect(saveNotice(null, oldFailure, NOW + 24 * 3_600_000)).toBeNull();
});
