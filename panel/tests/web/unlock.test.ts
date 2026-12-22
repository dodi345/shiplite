import { afterEach, beforeEach, expect, it, vi } from "vitest";
import * as unlocks from "../../web/src/lib/unlock";

beforeEach(() => vi.useFakeTimers());
afterEach(() => {
  unlocks.clear();
  vi.useRealTimers();
});

it("satu aplikasi terbuka 10 menit, aplikasi lain tetap terkunci", () => {
  unlocks.opened("toko");
  expect(unlocks.isOpen("toko")).toBe(true);
  expect(unlocks.isOpen("kasir")).toBe(false);
  vi.advanceTimersByTime(10 * 60_000);
  expect(unlocks.isOpen("toko")).toBe(false);
});

it("pendengar diberi tahu saat dibuka, saat waktunya habis, dan saat dikunci server", () => {
  const listener = vi.fn();
  const stop = unlocks.subscribe(listener);
  unlocks.opened("toko");
  expect(listener).toHaveBeenCalledTimes(1);
  vi.advanceTimersByTime(10 * 60_000);
  expect(listener).toHaveBeenCalledTimes(2);
  unlocks.opened("toko");
  unlocks.locked("toko");
  expect(unlocks.isOpen("toko")).toBe(false);
  expect(listener).toHaveBeenCalledTimes(4);
  stop();
  unlocks.opened("toko");
  expect(listener).toHaveBeenCalledTimes(4);
});

it("membuka lagi memperpanjang waktunya", () => {
  unlocks.opened("toko");
  vi.advanceTimersByTime(6 * 60_000);
  unlocks.opened("toko");
  vi.advanceTimersByTime(6 * 60_000);
  expect(unlocks.isOpen("toko")).toBe(true);
});

it("jawaban yang tiba setelah sesi berakhir tidak membuka aplikasi di sesi berikutnya", () => {
  const late = unlocks.opening("toko");
  unlocks.clear();
  late();
  expect(unlocks.isOpen("toko")).toBe(false);
  unlocks.opening("toko")();
  expect(unlocks.isOpen("toko")).toBe(true);
});
