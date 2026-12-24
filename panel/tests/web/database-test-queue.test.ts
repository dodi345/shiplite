import { describe, expect, it } from "vitest";
import { ApiError } from "../../web/src/api";
import { createQueue, isTestBusy, whenFree } from "../../web/src/lib/database-test-queue";

const busy = () => new ApiError(429, "Masih ada tes koneksi yang berjalan.");
const soon = () => new Promise<void>((resolve) => setTimeout(resolve, 5));

describe("connection tests one after another", () => {
  it("the next starts when the one before it has ended, also after a failure", async () => {
    const inLine = createQueue();
    const log: string[] = [];
    const work = (name: string, fail = false) =>
      inLine(async () => {
        log.push(`${name} starts`);
        await soon();
        log.push(`${name} ends`);
        if (fail) throw new Error(name);
        return name;
      });
    const answers = await Promise.allSettled([work("a", true), work("b"), work("c")]);
    expect(answers.map(({ status }) => status)).toEqual(["rejected", "fulfilled", "fulfilled"]);
    expect(log).toEqual(["a starts", "a ends", "b starts", "b ends", "c starts", "c ends"]);
  });

  it("one that nobody waits for lets the next go, but never past the one that runs", async () => {
    const inLine = createQueue();
    const log: string[] = [];
    const never = new Promise<void>(() => {});
    const gate = () => {
      let open = () => {};
      const opened = new Promise<void>((resolve) => {
        open = resolve;
      });
      return { open, opened };
    };
    const [first, second, running] = [gate(), gate(), gate()];
    const start = (name: string, until: Promise<void>, left: Promise<void>) =>
      void inLine(async () => {
        log.push(name);
        await until;
      }, left);
    start("a", never, first.opened);
    start("b", running.opened, never);
    start("c", never, second.opened);
    start("d", never, never);
    await soon();
    expect(log).toEqual(["a"]);
    // "c" is given up while it still waits.
    second.open();
    first.open();
    await soon();
    expect(log).toEqual(["a", "b"]);
    running.open();
    await soon();
    expect(log).toEqual(["a", "b", "c", "d"]);
  });
});

describe("a test that the server does not take yet", () => {
  /** Refused `times` times. */
  const server = (times: number) => {
    let asked = 0;
    const ask = async () => {
      asked += 1;
      if (asked <= times) throw busy();
      return "ok";
    };
    return { ask, asked: () => asked };
  };
  const waits: number[] = [];
  const pause = async (ms: number) => void waits.push(ms);

  it("is asked again until it is", async () => {
    const { ask, asked } = server(3);
    expect(await whenFree(ask, () => true, pause)).toBe("ok");
    expect(asked()).toBe(4);
  });

  it("longer than the longest test, but not forever, and then it says that it was busy", async () => {
    waits.length = 0;
    const { ask, asked } = server(Number.POSITIVE_INFINITY);
    const error = await whenFree(ask, () => true, pause).catch((failure: unknown) => failure);
    expect(isTestBusy(error)).toBe(true);
    const total = waits.reduce((sum, ms) => sum + ms, 0);
    expect(total).toBeGreaterThan(18_000);
    expect(total).toBeLessThan(60_000);
    expect(asked()).toBe(waits.length + 1);
  });

  it("is not asked again when nobody waits for it", async () => {
    const { ask, asked } = server(5);
    await expect(whenFree(ask, () => false, pause)).rejects.toSatisfy(isTestBusy);
    expect(asked()).toBe(1);
  });

  it("any other failure is an answer", async () => {
    const lost = new ApiError(0, "Tidak ada jawaban dari panel.");
    await expect(
      whenFree(
        () => Promise.reject(lost),
        () => true,
        pause,
      ),
    ).rejects.toBe(lost);
    expect(isTestBusy(lost)).toBe(false);
    expect(isTestBusy(new Error("429"))).toBe(false);
  });
});
