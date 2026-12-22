/**
 * Satu panggilan untuk permintaan yang sama: selama jawabannya masih ditunggu, atau dalam `keepMs` sejak dimulai.
 * Kegagalan tidak disimpan.
 */
export function createShare<T>(opts: { keepMs: number; now: () => number }) {
  const entries = new Map<string, { at: number; pending: boolean; answer: Promise<T> }>();
  return {
    read(key: string, load: () => Promise<T>): Promise<T> {
      // Selisih mutlak: jam server yang mundur tidak boleh membuat jawaban lama berlaku terus.
      for (const [other, entry] of entries)
        if (!entry.pending && Math.abs(opts.now() - entry.at) >= opts.keepMs) entries.delete(other);
      const existing = entries.get(key);
      if (existing) return existing.answer;
      const answer = load();
      const entry = { at: opts.now(), pending: true, answer };
      entries.set(key, entry);
      answer.then(
        () => {
          entry.pending = false;
        },
        () => {
          if (entries.get(key) === entry) entries.delete(key);
        },
      );
      return answer;
    },
    /** Buang semuanya, juga yang masih ditunggu: permintaan berikutnya bertanya lagi. */
    drop: () => entries.clear(),
  };
}
