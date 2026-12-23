import { isIPv4, isIPv6 } from "node:net";

const IDLE_RESET_MS = 15 * 60 * 1000;
const MAX_DELAY_MS = 30_000;
/** Peta limiter disapu (entri kedaluwarsa dibuang) begitu lebih besar dari ini. */
const SWEEP_MIN = 1000;
/** Batas keras isi peta limiter: yang paling lama tidak gagal dibuang dulu. */
const MAX_ENTRIES = 10_000;

/** 8 grup 16-bit dari alamat IPv6 yang sudah valid (boleh memuat IPv4 di ujung, mis. ::ffff:203.0.113.10). */
function ipv6Groups(address: string): number[] {
  let text = address;
  const v4 = /(\d+)\.(\d+)\.(\d+)\.(\d+)$/.exec(text);
  if (v4) {
    const [a, b, c, d] = v4.slice(1).map(Number) as [number, number, number, number];
    text = `${text.slice(0, v4.index)}${((a << 8) | b).toString(16)}:${((c << 8) | d).toString(16)}`;
  }
  const [head = "", tail] = text.split("::");
  const parse = (part: string) => (part === "" ? [] : part.split(":").map((g) => parseInt(g, 16)));
  const left = parse(head);
  const right = tail === undefined ? [] : parse(tail);
  return [...left, ...Array<number>(8 - left.length - right.length).fill(0), ...right];
}

/**
 * Kunci limiter per alamat pengunjung: IPv4 apa adanya, IPv6 satu prefiks /64 (satu pelanggan IPv6 biasanya
 * mendapat satu /64 penuh, jadi berganti alamat di dalamnya tidak menambah jatah), IPv4-mapped IPv6 = IPv4-nya.
 */
export function limiterKey(ip: string): string {
  const address = ip.trim().toLowerCase().replace(/%.*$/, "");
  if (isIPv4(address) || !isIPv6(address)) return address;
  const groups = ipv6Groups(address);
  if (groups.slice(0, 5).every((g) => g === 0) && groups[5] === 0xffff) {
    const [hi = 0, lo = 0] = groups.slice(6);
    return [hi >> 8, hi & 255, lo >> 8, lo & 255].join(".");
  }
  return `${groups
    .slice(0, 4)
    .map((g) => g.toString(16))
    .join(":")}::/64`;
}

/**
 * Peta kunci → entri yang tidak tumbuh tanpa batas: entri kedaluwarsa disapu saat peta membesar, dan isinya
 * maksimal MAX_ENTRIES (urutan peta = urutan gagal terakhir, yang paling lama dibuang dulu).
 */
function boundedMap<V>(expired: (value: V) => boolean) {
  const entries = new Map<string, V>();
  let sweepAt = SWEEP_MIN;
  return {
    live(key: string): V | undefined {
      const value = entries.get(key);
      return value !== undefined && !expired(value) ? value : undefined;
    },
    set(key: string, value: V) {
      entries.delete(key);
      entries.set(key, value);
      if (entries.size > sweepAt) {
        for (const [k, v] of entries) if (expired(v)) entries.delete(k);
        sweepAt = Math.min(MAX_ENTRIES, Math.max(SWEEP_MIN, entries.size * 2));
      }
      for (const oldest of entries.keys()) {
        if (entries.size <= MAX_ENTRIES) break;
        entries.delete(oldest);
      }
    },
    delete(key: string) {
      entries.delete(key);
    },
    size: () => entries.size,
  };
}

/** Batas gagal per kunci dalam satu jendela waktu (jendela dimulai dari kegagalan pertama). */
export function createWindowLimiter(opts: { limit: number; windowMs: number; now: () => number }): {
  blocked(key: string): boolean;
  fail(key: string): void;
  reset(key: string): void;
  size(): number;
} {
  const entries = boundedMap<{ count: number; resetAt: number }>(
    (entry) => entry.resetAt <= opts.now(),
  );
  return {
    blocked(key) {
      const entry = entries.live(key);
      return entry !== undefined && entry.count >= opts.limit;
    },
    fail(key) {
      const current = entries.live(key) ?? { count: 0, resetAt: opts.now() + opts.windowMs };
      entries.set(key, { ...current, count: current.count + 1 });
    },
    reset(key) {
      entries.delete(key);
    },
    size: entries.size,
  };
}

export const TOO_MANY_TESTS = "Terlalu banyak tes koneksi. Coba lagi dalam satu menit.";
/** Tests of a connection or a channel: 10 per minute and key. Every test counts, successful or not. */
export const createTestLimiter = (now: () => number) =>
  createWindowLimiter({ limit: 10, windowMs: 60_000, now });

/** Jeda setelah `failures` kegagalan berturut-turut: 0 sampai 2 gagal, lalu 1 s, 2 s, 4 s, ... maks 30 s. */
export function userDelayMs(failures: number): number {
  if (failures < 3) return 0;
  return Math.min(2 ** (failures - 3) * 1000, MAX_DELAY_MS);
}

/** Jeda progresif per kunci (username, huruf kecil). Tidak pernah mengunci: jeda maksimal 30 detik. */
export function createUserDelay(opts: { now: () => number }): {
  waitMs(key: string): number;
  fail(key: string): void;
  reset(key: string): void;
  size(): number;
} {
  const entries = boundedMap<{ count: number; lastAt: number }>(
    (entry) => opts.now() - entry.lastAt >= IDLE_RESET_MS,
  );
  return {
    waitMs(key) {
      const entry = entries.live(key.toLowerCase());
      if (!entry) return 0;
      return Math.max(0, entry.lastAt + userDelayMs(entry.count) - opts.now());
    },
    fail(key) {
      const k = key.toLowerCase();
      entries.set(k, { count: (entries.live(k)?.count ?? 0) + 1, lastAt: opts.now() });
    },
    reset(key) {
      entries.delete(key.toLowerCase());
    },
    size: entries.size,
  };
}
