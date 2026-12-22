import { createServer, type RequestListener, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createTunnelReader } from "../src/tunnel.js";

const URL_BASE = "http://127.0.0.1:462";
const HOST = "abc.trycloudflare.com";
const NONE = { host: null, ready: false };

let now: number;
let urls: string[];
let ready: number;
let body: string;
let down: boolean;

/** Server metrics cloudflared palsu. */
const metricsFetch = (async (input: string | URL | Request) => {
  const url = String(input);
  urls.push(url);
  if (down) throw new TypeError("fetch failed");
  return url.endsWith("/ready") ? new Response("{}", { status: ready }) : new Response(body);
}) as typeof fetch;

const reader = (fetchFn: typeof fetch = metricsFetch, base = URL_BASE) =>
  createTunnelReader({ metricsUrl: () => base, fetch: fetchFn, now: () => now });
const serve = (hostname: unknown) => {
  body = JSON.stringify({ hostname });
};
const refreshes = () => urls.filter((url) => url.endsWith("/ready")).length;

beforeEach(() => {
  now = 1_795_600_000_000;
  urls = [];
  ready = 200;
  down = false;
  serve(HOST);
});

describe("read", () => {
  it("/ready 200 + hostname valid = hidup; selalu membaca ulang dan menyimpan host", async () => {
    const tunnel = reader();
    expect(tunnel.cached()).toBeNull();
    expect(await tunnel.read()).toEqual({ host: HOST, ready: true });
    expect([...urls].sort()).toEqual([`${URL_BASE}/quicktunnel`, `${URL_BASE}/ready`]);
    expect(tunnel.cached()).toBe(HOST);
    serve("baru.trycloudflare.com");
    expect(await tunnel.read()).toEqual({ host: "baru.trycloudflare.com", ready: true });
    expect(tunnel.cached()).toBe("baru.trycloudflare.com");
  });

  it("/ready 503: hostname tetap dilaporkan, tidak hidup", async () => {
    ready = 503;
    expect(await reader().read()).toEqual({ host: HOST, ready: false });
  });

  it("fetch gagal, JSON rusak, atau hostname tidak valid = tidak ada tunnel, tidak melempar", async () => {
    const tunnel = reader();
    await tunnel.read();
    down = true;
    expect(await tunnel.read()).toEqual(NONE);
    // Proses cloudflared baru = alamat baru, jadi alamat lama tidak dipertahankan.
    expect(tunnel.cached()).toBeNull();
    down = false;
    for (const bad of ["bukan json", "null", "{}"]) {
      body = bad;
      expect(await tunnel.read()).toEqual(NONE);
    }
    for (const hostname of ["", "evil.example.com", `${HOST}.example.com`, `${HOST}\n`, [HOST]]) {
      serve(hostname);
      expect(await tunnel.read()).toEqual(NONE);
    }
  });

  it("alamat metrics dibaca ulang tiap kali", async () => {
    let base = URL_BASE;
    const tunnel = createTunnelReader({
      metricsUrl: () => base,
      fetch: metricsFetch,
      now: () => now,
    });
    await tunnel.read();
    base = "http://127.0.0.1:4999";
    urls = [];
    await tunnel.read();
    expect([...urls].sort()).toEqual([`${base}/quicktunnel`, `${base}/ready`]);
  });
});

describe("pembacaan yang tumpang tindih", () => {
  /** Tiap pembacaan menunggu dijawab lewat `answer[i]`; null = cloudflared tidak menjawab. */
  const manualReader = () => {
    const answer: ((hostname: string | null) => void)[] = [];
    const tunnel = reader(((input: string | URL | Request) => {
      if (String(input).endsWith("/ready")) return Promise.resolve(new Response("{}"));
      return new Promise<Response>((resolve, reject) => {
        answer.push((hostname) =>
          hostname === null
            ? reject(new TypeError("fetch failed"))
            : resolve(Response.json({ hostname })),
        );
      });
    }) as typeof fetch);
    return { tunnel, answer };
  };

  it("pembacaan lama yang selesai belakangan tidak menimpa hasil yang lebih baru", async () => {
    for (const newest of ["baru.trycloudflare.com", null]) {
      const { tunnel, answer } = manualReader();
      const older = tunnel.read();
      const newer = tunnel.read();
      answer[1]?.(newest);
      await newer;
      answer[0]?.(HOST);
      expect((await older).host).toBe(HOST);
      expect(tunnel.cached()).toBe(newest);
    }
  });

  it("pembacaan lama yang selesai duluan tetap disimpan selagi yang baru belum selesai", async () => {
    const { tunnel, answer } = manualReader();
    const older = tunnel.read();
    const newer = tunnel.read();
    answer[0]?.(HOST);
    await older;
    expect(tunnel.cached()).toBe(HOST);
    answer[1]?.("baru.trycloudflare.com");
    await newer;
    expect(tunnel.cached()).toBe("baru.trycloudflare.com");
  });
});

describe("read lewat HTTP sungguhan", () => {
  const servers: Server[] = [];
  const listen = async (handler: RequestListener) => {
    const server = createServer(handler);
    servers.push(server);
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  };
  afterEach(() => {
    for (const server of servers.splice(0)) {
      server.closeAllConnections();
      server.close();
    }
  });

  it("server metrics yang tidak menjawab: selesai dalam batas 2 detik", async () => {
    const timeout = vi.spyOn(AbortSignal, "timeout");
    try {
      const base = await listen(() => {});
      const started = performance.now();
      expect(await reader(fetch, base).read()).toEqual(NONE);
      expect(performance.now() - started).toBeLessThan(4000);
      expect(timeout.mock.calls).toEqual([[2000]]);
    } finally {
      timeout.mockRestore();
    }
  });

  it("body dibaca paling banyak 4 KB; lebih panjang = tidak ada tunnel", async () => {
    serve(HOST);
    body = body.padEnd(4096);
    expect(await reader().read()).toEqual({ host: HOST, ready: true });
    body = body.padEnd(4097);
    expect(await reader().read()).toEqual(NONE);
  });

  it("body tanpa akhir: berhenti jauh sebelum batas waktu, sambungan diputus", async () => {
    let sent = 0;
    const base = await listen((req, res) => {
      if (req.url === "/ready") {
        res.end("{}");
        return;
      }
      const chunk = Buffer.alloc(64 * 1024, 32);
      const more = () => {
        while (!res.destroyed) {
          sent += chunk.length;
          if (!res.write(chunk)) {
            res.once("drain", more);
            return;
          }
        }
      };
      more();
    });
    expect(await reader(fetch, base).read()).toEqual(NONE);
    expect(sent).toBeLessThan(32 * 1024 * 1024);
  });

  it("redirect tidak diikuti: panel tidak bisa diarahkan ke URL lain", async () => {
    let hits = 0;
    const other = await listen((_req, res) => {
      hits += 1;
      res.end(JSON.stringify({ hostname: HOST }));
    });
    const base = await listen((req, res) => {
      res.writeHead(302, { location: `${other}${req.url}` }).end();
    });
    expect(await reader(fetch, base).read()).toEqual(NONE);
    expect(hits).toBe(0);
  });
});

describe("hostFor", () => {
  it("Host sama dengan cache: tanpa fetch", async () => {
    const tunnel = reader();
    await tunnel.read();
    urls = [];
    now += 60_000;
    expect(await tunnel.hostFor(HOST)).toBe(HOST);
    expect(urls).toEqual([]);
  });

  it("Host beda: satu penyegaran, hasilnya host dari metrics", async () => {
    const tunnel = reader();
    expect(await tunnel.hostFor(HOST)).toBe(HOST);
    expect(refreshes()).toBe(1);
    serve("baru.trycloudflare.com");
    now += 2000;
    expect(await tunnel.hostFor("baru.trycloudflare.com")).toBe("baru.trycloudflare.com");
    expect(refreshes()).toBe(2);
  });

  it("50 Host palsu serentak, lalu berurutan dalam 2 detik: satu penyegaran, Host kiriman tidak pernah dipakai", async () => {
    const tunnel = reader();
    const hosts = await Promise.all(
      Array.from({ length: 50 }, (_, i) => tunnel.hostFor(`palsu${i}.trycloudflare.com`)),
    );
    expect(new Set(hosts)).toEqual(new Set([HOST]));
    now += 1999;
    expect(await tunnel.hostFor("lain.trycloudflare.com")).toBe(HOST);
    expect(await tunnel.hostFor(undefined)).toBe(HOST);
    expect(refreshes()).toBe(1);
    now += 1;
    expect(await tunnel.hostFor("lain.trycloudflare.com")).toBe(HOST);
    expect(refreshes()).toBe(2);
  });

  it("metrics mati: null, dan penyegaran tetap dibatasi", async () => {
    down = true;
    const tunnel = reader();
    expect(await tunnel.hostFor(HOST)).toBeNull();
    expect(await tunnel.hostFor(HOST)).toBeNull();
    expect(refreshes()).toBe(1);
    down = false;
    now += 2000;
    expect(await tunnel.hostFor(HOST)).toBe(HOST);
  });
});
