import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { JobView } from "../../web/src/api";
import { blocking, databaseWaits, findRunning, watchJobs } from "../../web/src/lib/job-watch";

const job = (extra: Partial<JobView> = {}): JobView => ({
  id: "a",
  type: "backup-now",
  target: null,
  actor: "admin",
  startedAt: "2026-12-22T00:00:00.000Z",
  finishedAt: null,
  status: "running",
  error: null,
  ...extra,
});
const failed = () => Promise.reject(new Error("putus"));

function setup(first: () => Promise<JobView[]> = async () => []) {
  const list = vi.fn(async (): Promise<JobView[]> => []).mockImplementationOnce(first);
  const find = vi.fn(async (_job: JobView): Promise<JobView | null> => null);
  const shown = vi.fn();
  const finished = vi.fn();
  const state = { hidden: false };
  const watch = watchJobs({ list, find, hidden: () => state.hidden, shown, finished });
  return { list, find, shown, finished, state, watch };
}

beforeEach(() => vi.useFakeTimers());
afterEach(() => vi.useRealTimers());

it("pekerjaan yang sudah berjalan ditemukan walau pemeriksaan pertama gagal", async () => {
  const { list, shown } = setup(failed);
  list.mockResolvedValue([job()]);
  await vi.advanceTimersByTimeAsync(2_000);
  expect(shown).toHaveBeenLastCalledWith([job()]);
});

it("tanpa pekerjaan berjalan, server tidak ditanya terus", async () => {
  const { list } = setup();
  await vi.advanceTimersByTimeAsync(60_000);
  expect(list).toHaveBeenCalledTimes(1);
});

it("selesai: penanda hilang, hasil dan onDone dipanggil sekali", async () => {
  const { list, shown, finished, watch } = setup();
  await vi.advanceTimersByTimeAsync(0);
  const onDone = vi.fn();
  watch.follow(job(), onDone);
  expect(shown).toHaveBeenLastCalledWith([job()]);
  const done = job({ status: "failed", error: "x" });
  list.mockResolvedValue([done]);
  await vi.advanceTimersByTimeAsync(10_000);
  expect(shown).toHaveBeenLastCalledWith([]);
  expect(finished.mock.calls).toEqual([[done]]);
  expect(onDone.mock.calls).toEqual([[done]]);
});

it("tab tersembunyi: setiap 15 detik; langsung diperiksa saat terlihat lagi", async () => {
  const { list, state, watch } = setup();
  await vi.advanceTimersByTimeAsync(0);
  list.mockResolvedValue([job()]);
  state.hidden = true;
  watch.follow(job());
  list.mockClear();
  await vi.advanceTimersByTimeAsync(14_000);
  expect(list).toHaveBeenCalledTimes(0);
  await vi.advanceTimersByTimeAsync(1_000);
  expect(list).toHaveBeenCalledTimes(1);
  state.hidden = false;
  watch.wake();
  await vi.advanceTimersByTimeAsync(0);
  expect(list).toHaveBeenCalledTimes(2);
  await vi.advanceTimersByTimeAsync(2_000);
  expect(list).toHaveBeenCalledTimes(3);
});

it("hilang dari daftar: dicari lewat id; hasilnya tetap disampaikan", async () => {
  const { find, finished, watch } = setup();
  await vi.advanceTimersByTimeAsync(0);
  const done = job({ status: "ok" });
  find.mockImplementationOnce(failed).mockResolvedValue(done);
  watch.follow(job());
  await vi.advanceTimersByTimeAsync(2_000);
  expect(finished).not.toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(2_000);
  expect(finished.mock.calls).toEqual([[done]]);
});

it("benar-benar hilang: penanda dihapus, onDone tidak dipanggil", async () => {
  const { list, shown, finished, watch } = setup();
  await vi.advanceTimersByTimeAsync(0);
  const onDone = vi.fn();
  watch.follow(job(), onDone);
  await vi.advanceTimersByTimeAsync(2_000);
  expect(shown).toHaveBeenLastCalledWith([]);
  list.mockClear();
  await vi.advanceTimersByTimeAsync(30_000);
  expect(list).not.toHaveBeenCalled();
  expect(finished).not.toHaveBeenCalled();
  expect(onDone).not.toHaveBeenCalled();
});

it("pekerjaan yang baru diikuti tidak ditimpa jawaban pemeriksaan sebelumnya", async () => {
  const { list, shown, watch } = setup();
  await vi.advanceTimersByTimeAsync(0);
  let reply: (jobs: JobView[]) => void = () => {};
  watch.follow(job());
  list.mockImplementationOnce(() => new Promise((resolve) => (reply = resolve)));
  await vi.advanceTimersByTimeAsync(2_000);
  const next = job({ id: "b" });
  watch.follow(next);
  reply([]);
  await vi.advanceTimersByTimeAsync(0);
  expect(shown).toHaveBeenLastCalledWith([job(), next]);
});

it("setelah berhenti tidak ada pemeriksaan lagi", async () => {
  const { list, watch } = setup();
  list.mockImplementation(failed);
  await vi.advanceTimersByTimeAsync(0);
  watch.stop();
  list.mockClear();
  watch.wake();
  await vi.advanceTimersByTimeAsync(30_000);
  expect(list).not.toHaveBeenCalled();
});

it("jawaban permintaan yang tiba setelah berhenti tidak menyalakan pemeriksaan lagi", async () => {
  const { list, shown, watch } = setup();
  await vi.advanceTimersByTimeAsync(0);
  watch.stop();
  list.mockClear();
  watch.follow(job());
  await vi.advanceTimersByTimeAsync(30_000);
  expect(list).not.toHaveBeenCalled();
  expect(shown).not.toHaveBeenCalled();
});

it("look: pekerjaan yang jawabannya hilang ditemukan walau halaman sudah diam", async () => {
  const { list, shown, watch } = setup();
  await vi.advanceTimersByTimeAsync(10_000);
  list.mockImplementationOnce(failed).mockResolvedValue([job()]);
  watch.look();
  await vi.advanceTimersByTimeAsync(2_000);
  expect(shown).toHaveBeenLastCalledWith([job()]);
});

it("look: pekerjaan yang baru dicatat server beberapa saat kemudian tetap ditemukan, lalu berhenti mencari", async () => {
  const { list, shown, watch } = setup();
  await vi.advanceTimersByTimeAsync(10_000);
  watch.look();
  await vi.advanceTimersByTimeAsync(30_000);
  expect(shown).not.toHaveBeenCalled();
  list.mockResolvedValue([job()]);
  await vi.advanceTimersByTimeAsync(2_000);
  expect(shown).toHaveBeenLastCalledWith([job()]);

  list.mockResolvedValue([job({ status: "ok" })]);
  await vi.advanceTimersByTimeAsync(60_000);
  list.mockClear();
  await vi.advanceTimersByTimeAsync(60_000);
  expect(list).not.toHaveBeenCalled();
});

it("look: tetap mencari setelah pekerjaan yang sedang diikuti berakhir", async () => {
  const { list, shown, finished, watch } = setup();
  await vi.advanceTimersByTimeAsync(0);
  list.mockResolvedValue([job()]);
  watch.follow(job());
  watch.look();
  await vi.advanceTimersByTimeAsync(4_000);
  const done = job({ status: "ok" });
  list.mockResolvedValue([done]);
  await vi.advanceTimersByTimeAsync(4_000);
  expect(finished.mock.calls).toEqual([[done]]);
  const next = job({ id: "b" });
  list.mockResolvedValue([next, done]);
  await vi.advanceTimersByTimeAsync(2_000);
  expect(shown).toHaveBeenLastCalledWith([next]);
});

it("tab yang diam memeriksa sekali saat terlihat lagi", async () => {
  const { list, shown, watch } = setup();
  await vi.advanceTimersByTimeAsync(10_000);
  list.mockClear();
  watch.wake();
  await vi.advanceTimersByTimeAsync(30_000);
  expect(list).toHaveBeenCalledTimes(1);
  list.mockResolvedValue([job()]);
  watch.wake();
  await vi.advanceTimersByTimeAsync(0);
  expect(shown).toHaveBeenLastCalledWith([job()]);
});

it("setelah berhenti, look tidak menyalakan pemeriksaan lagi", async () => {
  const { list, watch } = setup();
  await vi.advanceTimersByTimeAsync(0);
  watch.stop();
  list.mockClear();
  watch.look();
  await vi.advanceTimersByTimeAsync(30_000);
  expect(list).not.toHaveBeenCalled();
});

describe("a freeze beside another job", () => {
  const freeze = job({ id: "f", type: "space-freeze", target: "Toko Budi" });
  const ended = (one: JobView): JobView => ({ ...one, status: "ok" });

  it("both are shown, and the end of each is told once, in either order", async () => {
    for (const [first, second] of [
      [job(), freeze],
      [freeze, job()],
    ] as const) {
      const { list, shown, finished, watch } = setup();
      await vi.advanceTimersByTimeAsync(0);
      const firstDone = vi.fn();
      const secondDone = vi.fn();
      watch.follow(job(), first.id === "a" ? firstDone : secondDone);
      watch.follow(freeze, first.id === "f" ? firstDone : secondDone);
      list.mockResolvedValue([job(), freeze]);
      expect(shown).toHaveBeenLastCalledWith([job(), freeze]);
      await vi.advanceTimersByTimeAsync(2_000);
      list.mockResolvedValue([ended(first), second]);
      await vi.advanceTimersByTimeAsync(2_000);
      expect(shown).toHaveBeenLastCalledWith([second]);
      expect(finished.mock.calls).toEqual([[ended(first)]]);
      list.mockResolvedValue([ended(first), ended(second)]);
      await vi.advanceTimersByTimeAsync(10_000);
      expect(shown).toHaveBeenLastCalledWith([]);
      expect(finished.mock.calls).toEqual([[ended(first)], [ended(second)]]);
      expect(firstDone.mock.calls).toEqual([[ended(first)]]);
      expect(secondDone.mock.calls).toEqual([[ended(second)]]);
      watch.stop();
    }
  });

  it("both end between two looks", async () => {
    const { list, finished, watch } = setup();
    await vi.advanceTimersByTimeAsync(0);
    watch.follow(job());
    watch.follow(freeze);
    list.mockResolvedValue([ended(freeze), ended(job())]);
    await vi.advanceTimersByTimeAsync(10_000);
    expect(finished.mock.calls).toEqual([[ended(job())], [ended(freeze)]]);
  });

  it("one started elsewhere is found while another is followed", async () => {
    const { list, shown, finished, watch } = setup();
    await vi.advanceTimersByTimeAsync(0);
    watch.follow(job());
    list.mockResolvedValue([freeze, job()]);
    await vi.advanceTimersByTimeAsync(2_000);
    expect(shown).toHaveBeenLastCalledWith([job(), freeze]);
    list.mockResolvedValue([ended(freeze), job()]);
    await vi.advanceTimersByTimeAsync(2_000);
    expect(finished.mock.calls).toEqual([[ended(freeze)]]);
  });

  it("one that cannot be looked up does not hold back the end of the other", async () => {
    const { list, find, shown, finished, watch } = setup();
    await vi.advanceTimersByTimeAsync(0);
    watch.follow(job());
    watch.follow(freeze);
    find.mockImplementation(failed);
    list.mockResolvedValue([ended(freeze)]);
    await vi.advanceTimersByTimeAsync(2_000);
    expect(finished.mock.calls).toEqual([[ended(freeze)]]);
    expect(shown).toHaveBeenLastCalledWith([job()]);
    find.mockResolvedValue(ended(job()));
    await vi.advanceTimersByTimeAsync(2_000);
    expect(finished.mock.calls).toEqual([[ended(freeze)], [ended(job())]]);
  });

  it("a page looks for its own job among all", () => {
    const jobs = [freeze, job({ target: "kasir" })];
    expect(findRunning(jobs, "backup-now", "kasir")?.id).toBe("a");
    expect(findRunning(jobs, "backup-now", null)).toBeNull();
    expect(findRunning([], "backup-now", null)).toBeNull();
  });
});

describe("blocking: what a new job waits for", () => {
  const command = job({ id: "b", type: "app-exec", target: "toko" });
  it("a command holds up nothing else on a shared server", () => {
    expect(blocking([command], true)).toEqual([]);
    expect(blocking([command], true, "blog")).toEqual([]);
  });
  it("but it holds up a change to its own app", () =>
    expect(blocking([command], true, "toko")).toEqual([command]));
  it("on a server of one person everything waits, as before", () =>
    expect(blocking([command], false)).toEqual([command]));
  it("other jobs always count", () => {
    expect(blocking([command, job()], true)).toEqual([job()]);
  });
  it("work on a database waits for a command of an app that uses it", () => {
    expect(databaseWaits([command], true, [{ app: "blog" }])).toBe(false);
    expect(databaseWaits([command], true, [{ app: "blog" }, { app: "toko" }])).toBe(true);
    expect(databaseWaits([command], false, [])).toBe(true);
    expect(databaseWaits([job()], true, [])).toBe(true);
  });
});
