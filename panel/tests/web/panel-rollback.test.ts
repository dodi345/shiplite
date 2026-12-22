import { afterEach, beforeEach, expect, it, vi } from "vitest";
import {
  followPanelRollback,
  type PanelState,
  type RollbackResult,
} from "../../web/src/pages/app/panel-rollback";

const BEFORE = "2026-12-22T00:00:00.000Z";
const FIRST = "2026-12-22T00:01:00.000Z";
const SECOND = "2026-12-22T00:02:00.000Z";
const was = (startedAt: string | null): PanelState => ({ release: "baru", startedAt });
const back = (startedAt: string | null): PanelState => ({ release: "lama", startedAt });

let answer: PanelState | null;
let result: RollbackResult | null;
/** Seperti fetch: tidak pernah menjawab, dan hanya berakhir jika dibatalkan. */
const hanging = (signal?: AbortSignal) =>
  new Promise<PanelState>((_, reject) => {
    signal?.addEventListener("abort", () => reject(new Error("Tidak ada jawaban dari panel.")));
  });
const seconds = (count: number) => vi.advanceTimersByTimeAsync(count * 1_000);

beforeEach(() => {
  vi.useFakeTimers();
  result = null;
  answer = was(BEFORE);
  const read = async () => {
    if (answer === null) throw new Error("Tidak ada jawaban dari panel.");
    return answer;
  };
  void followPanelRollback({ to: "lama", startedAt: BEFORE, read }).then((value) => {
    result = value;
  });
});
afterEach(() => vi.useRealTimers());

it("selesai hanya jika versi yang dituju benar-benar dipakai", async () => {
  await seconds(4);
  answer = null;
  await seconds(20);
  // Versi yang dituju sudah menjawab, tetapi engine masih memeriksanya.
  answer = was(FIRST);
  await seconds(20);
  expect(result).toBeNull();
  answer = back(FIRST);
  await seconds(2);
  expect(result).toBe("done");
});

it("dikembalikan engine: panel menjawab lagi, tetapi tetap dengan versi semula", async () => {
  answer = null;
  await seconds(70);
  answer = was(FIRST);
  await seconds(30);
  answer = was(SECOND);
  await seconds(30);
  // Hitungannya mulai lagi setiap panel dimulai ulang.
  expect(result).toBeNull();
  await seconds(20);
  expect(result).toBe("reverted");
});

it("panel tidak kembali, atau tidak pernah dimulai ulang: belum dapat dipastikan", async () => {
  await seconds(150);
  expect(result).toBeNull();
  answer = null;
  await seconds(60);
  expect(result).toBe("unknown");
});

it("versi lama yang belum menyebut waktu mulainya tetap dikenali dari versinya", async () => {
  answer = back(null);
  await seconds(2);
  expect(result).toBe("done");
});

it("satu permintaan yang menggantung tidak menahan pemeriksaan berikutnya", async () => {
  let asked = 0;
  let value: RollbackResult | null = null;
  const read = (signal?: AbortSignal) => {
    asked += 1;
    return asked > 1 ? Promise.resolve(back(FIRST)) : hanging(signal);
  };
  void followPanelRollback({ to: "lama", startedAt: BEFORE, read }).then((now) => {
    value = now;
  });
  await seconds(10);
  expect(value).toBe("done");
});

it("semua permintaan menggantung: tetap berakhir pada batas waktunya", async () => {
  let value: RollbackResult | null = null;
  void followPanelRollback({ to: "lama", startedAt: BEFORE, read: hanging }).then((now) => {
    value = now;
  });
  await seconds(210);
  expect(value).toBe("unknown");
});
