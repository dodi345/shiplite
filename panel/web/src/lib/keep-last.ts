/**
 * Memory for the last answer only, for `keptMs`. It outlives the page, so the key must say everything the answer depends
 * on, the user and the space included.
 */
export function keepLast<T>(keptMs: number, now: () => number = Date.now) {
  let last: { key: string; at: number; value: T } | null = null;
  return {
    get: (key: string): T | null =>
      last?.key === key && now() - last.at < keptMs ? last.value : null,
    put(key: string, value: T): void {
      last = { key, at: now(), value };
    },
    clear(): void {
      last = null;
    },
  };
}
