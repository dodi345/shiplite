/**
 * Satu panggilan untuk permintaan yang sama: selama jawabannya masih ditunggu, atau dalam `keepMs` sejak dimulai.
 * Kegagalan tidak disimpan, kecuali selama `keepFailureMs(error)`.
 */
export function createShare<T>(opts: {
  keepMs: number;
  keepFailureMs?: (error: unknown) => number;
  now: () => number;
}) {
  type Entry = {
    at: number;
    keepMs: number;
    pending: boolean;
    failed: boolean;
    answer: Promise<T>;
  };
  const entries = new Map<string, Entry>();
  return {
    /** `fresh` = do not use an earlier answer. A failure that is kept still counts. */
    read(key: string, load: () => Promise<T>, { fresh = false } = {}): Promise<T> {
      // Selisih mutlak: jam server yang mundur tidak boleh membuat jawaban lama berlaku terus.
      for (const [other, entry] of entries)
        if (!entry.pending && Math.abs(opts.now() - entry.at) >= entry.keepMs)
          entries.delete(other);
      const existing = entries.get(key);
      if (existing && (!fresh || existing.failed)) return existing.answer;
      const answer = load();
      const entry = { at: opts.now(), keepMs: opts.keepMs, pending: true, failed: false, answer };
      entries.set(key, entry);
      answer.then(
        () => {
          entry.pending = false;
        },
        (error) => {
          entry.pending = false;
          entry.failed = true;
          entry.keepMs = opts.keepFailureMs?.(error) ?? 0;
          if (entry.keepMs === 0 && entries.get(key) === entry) entries.delete(key);
        },
      );
      return answer;
    },
    /** Buang semuanya, juga yang masih ditunggu: permintaan berikutnya bertanya lagi. */
    drop: () => entries.clear(),
  };
}
