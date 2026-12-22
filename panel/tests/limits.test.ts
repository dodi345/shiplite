import { describe, expect, it } from "vitest";
import {
  createUserDelay,
  createWindowLimiter,
  limiterKey,
  userDelayMs,
} from "../src/http/limits.js";

describe("createWindowLimiter", () => {
  it("memblokir setelah limit gagal, jendela habis membuka lagi, reset membuka", () => {
    let now = 1000;
    const l = createWindowLimiter({ limit: 2, windowMs: 1000, now: () => now });
    l.fail("a");
    expect(l.blocked("a")).toBe(false);
    l.fail("a");
    expect(l.blocked("a")).toBe(true);
    expect(l.blocked("b")).toBe(false);
    now += 1000;
    expect(l.blocked("a")).toBe(false);
    l.fail("a");
    l.fail("a");
    l.reset("a");
    expect(l.blocked("a")).toBe(false);
  });
});

describe("jeda per username", () => {
  it("userDelayMs: 0,1,2 => 0; 3 => 1000; 4 => 2000; 5 => 4000; 6 => 8000; 7 => 16000; 8 => 30000; 20 => 30000", () => {
    const got = [0, 1, 2, 3, 4, 5, 6, 7, 8, 20].map(userDelayMs);
    expect(got).toEqual([0, 0, 0, 1000, 2000, 4000, 8000, 16000, 30000, 30000]);
  });

  it("kunci huruf kecil; jeda dihitung dari gagal terakhir", () => {
    let now = 0;
    const d = createUserDelay({ now: () => now });
    d.fail("Budi");
    d.fail("BUDI");
    expect(d.waitMs("budi")).toBe(0);
    d.fail("budi");
    expect(d.waitMs("Budi")).toBe(1000);
    now += 400;
    expect(d.waitMs("budi")).toBe(600);
    now += 600;
    expect(d.waitMs("budi")).toBe(0);
  });

  it("jeda tidak pernah lebih dari 30 detik; reset mengosongkan", () => {
    let now = 0;
    const d = createUserDelay({ now: () => now });
    for (let i = 0; i < 50; i += 1) {
      d.fail("budi");
      expect(d.waitMs("budi")).toBeLessThanOrEqual(30_000);
      now += 30_000;
    }
    d.fail("budi");
    expect(d.waitMs("budi")).toBe(30_000);
    d.reset("budi");
    expect(d.waitMs("budi")).toBe(0);
  });

  it("15 menit tanpa gagal: hitungan kembali 0", () => {
    let now = 0;
    const d = createUserDelay({ now: () => now });
    for (let i = 0; i < 6; i += 1) d.fail("budi");
    now += 15 * 60 * 1000;
    d.fail("budi");
    expect(d.waitMs("budi")).toBe(0);
  });
});

describe("limiterKey", () => {
  it("IPv4 apa adanya; IPv6 jadi prefiks /64; IPv4-mapped IPv6 dianggap IPv4", () => {
    expect(limiterKey("203.0.113.10")).toBe("203.0.113.10");
    expect(limiterKey("2001:db8:1:2:3:4:5:6")).toBe("2001:db8:1:2::/64");
    expect(limiterKey("2001:db8:1:2::9")).toBe("2001:db8:1:2::/64");
    expect(limiterKey("2001:0DB8:0001:0002::1")).toBe("2001:db8:1:2::/64");
    expect(limiterKey("2001:db8:1:3::1")).toBe("2001:db8:1:3::/64");
    expect(limiterKey("2001:db8::1")).toBe("2001:db8:0:0::/64");
    expect(limiterKey("::1")).toBe("0:0:0:0::/64");
    expect(limiterKey("fe80::1%eth0")).toBe("fe80:0:0:0::/64");
    expect(limiterKey("::ffff:203.0.113.10")).toBe("203.0.113.10");
    expect(limiterKey("::FFFF:cb00:710a")).toBe("203.0.113.10");
    expect(limiterKey("unknown")).toBe("unknown");
  });
});

describe("peta limiter dibersihkan dan dibatasi", () => {
  it("createWindowLimiter: entri kedaluwarsa disapu saat peta > 1000", () => {
    let now = 0;
    const l = createWindowLimiter({ limit: 5, windowMs: 1000, now: () => now });
    for (let i = 0; i < 1000; i += 1) l.fail(`10.0.${i >> 8}.${i & 255}`);
    expect(l.size()).toBe(1000);
    now += 1000;
    l.fail("baru");
    expect(l.size()).toBe(1);
    expect(l.blocked("baru")).toBe(false);
  });

  it("createUserDelay: entri yang diam 15 menit disapu saat peta > 1000", () => {
    let now = 0;
    const d = createUserDelay({ now: () => now });
    for (let i = 0; i < 1000; i += 1) d.fail(`user${i}`);
    expect(d.size()).toBe(1000);
    now += 15 * 60 * 1000;
    d.fail("baru");
    expect(d.size()).toBe(1);
  });

  it("maksimal 10 000 entri: yang paling lama tidak gagal dibuang dulu", () => {
    const now = 0;
    const l = createWindowLimiter({ limit: 1, windowMs: 60_000, now: () => now });
    for (let i = 0; i < 10_005; i += 1) l.fail(`k${i}`);
    expect(l.size()).toBe(10_000);
    expect(l.blocked("k0")).toBe(false);
    expect(l.blocked("k4")).toBe(false);
    expect(l.blocked("k5")).toBe(true);
    expect(l.blocked("k10004")).toBe(true);

    const d = createUserDelay({ now: () => now });
    for (let i = 0; i < 10_005; i += 1) d.fail(`u${i}`);
    expect(d.size()).toBe(10_000);
  });
});
