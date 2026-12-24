import { ApiError } from "../api";

// The panel runs one connection test for each user. Tests of one page therefore wait for each other, and one that still
// runs elsewhere, as in the page before a reload, is waited for.

const NEVER = new Promise<void>(() => {});

/** Runs what it is given one after another. Work that nobody waits for any more (`left`) lets the next one go. */
export function createQueue() {
  let last: Promise<unknown> = Promise.resolve();
  return <T>(work: () => Promise<T>, left: Promise<void> = NEVER): Promise<T> => {
    const before = last;
    const mine = before.then(work);
    // Only after `before`: one that is given up while it still waits must not let the next one past.
    last = before.then(() => Promise.race([mine.catch(() => {}), left]));
    return mine;
  };
}

/** The test was not started: this says nothing about the connection. */
export const isTestBusy = (error: unknown): boolean =>
  error instanceof ApiError && error.status === 429;

/** The agent gives up on a test after about 18 seconds. */
const PAUSE_MS = 2_000;
const TRIES = 13;

/** Asks again while the server is busy with another test, a limited number of times and only as long as it is `wanted`. */
export async function whenFree<T>(
  ask: () => Promise<T>,
  wanted: () => boolean,
  pause: (ms: number) => Promise<void> = (ms) => new Promise((done) => setTimeout(done, ms)),
): Promise<T> {
  for (let tries = 1; ; tries += 1) {
    try {
      return await ask();
    } catch (error) {
      if (!isTestBusy(error) || tries >= TRIES) throw error;
      if (wanted()) await pause(PAUSE_MS);
      if (!wanted()) throw error;
    }
  }
}
