import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { waitForPanel } from "../../web/src/lib/restart";

const OLD = "2026-12-22T00:00:00.000Z";
const NEW = "2026-12-22T00:05:00.000Z";

const answer = (startedAt: string) => async () => Response.json({ startedAt });
const down = async () => {
  throw new TypeError("Failed to fetch");
};
/** Panel sudah mati tetapi koneksinya tidak ditutup: hanya selesai jika dibatalkan. */
const silent = (_url: unknown, init?: RequestInit) =>
  new Promise<Response>((_resolve, reject) => {
    init?.signal?.addEventListener("abort", () => reject(new Error("dibatalkan")));
  });

const fetchMock = vi.fn<typeof fetch>();
let result: string | null;

const start = () => {
  result = null;
  void waitForPanel(OLD).then((value) => {
    result = value;
  });
};

beforeEach(() => {
  vi.useFakeTimers();
  fetchMock.mockReset();
  vi.stubGlobal("fetch", fetchMock);
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

it("koneksi putus lalu kembali dengan startedAt baru: restarted", async () => {
  fetchMock.mockImplementationOnce(answer(OLD)).mockImplementationOnce(down);
  fetchMock.mockImplementationOnce(async () => new Response("Bad gateway", { status: 502 }));
  fetchMock.mockImplementation(answer(NEW));
  start();
  await vi.advanceTimersByTimeAsync(3_000);
  expect(result).toBeNull();
  await vi.advanceTimersByTimeAsync(1_000);
  expect(result).toBe("restarted");
  expect(fetchMock).toHaveBeenCalledTimes(4);
});

it("panel tidak pernah kembali: timeout setelah 90 detik", async () => {
  fetchMock.mockImplementation(down);
  start();
  await vi.advanceTimersByTimeAsync(89_000);
  expect(result).toBeNull();
  await vi.advanceTimersByTimeAsync(2_000);
  expect(result).toBe("timeout");
});

it("startedAt tetap yang lama: timeout", async () => {
  fetchMock.mockImplementation(answer(OLD));
  start();
  await vi.advanceTimersByTimeAsync(91_000);
  expect(result).toBe("timeout");
});

it("permintaan yang menggantung dibatalkan, tidak menahan pemeriksaan berikutnya", async () => {
  fetchMock.mockImplementationOnce(silent);
  fetchMock.mockImplementation(answer(NEW));
  start();
  await vi.advanceTimersByTimeAsync(10_000);
  expect(result).toBe("restarted");
});

it("semua permintaan menggantung: tetap selesai sekitar 90 detik", async () => {
  fetchMock.mockImplementation(silent);
  start();
  await vi.advanceTimersByTimeAsync(96_000);
  expect(result).toBe("timeout");
});
