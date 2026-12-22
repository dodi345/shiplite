// @ts-check
import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { afterEach, beforeEach, describe, it } from "node:test";
import {
  readTunnel,
  startTunnel,
  stopTunnel,
  TUNNEL_METRICS_PORT,
  TUNNEL_METRICS_URL,
  TUNNEL_PORT,
  TUNNEL_UNIT,
  tunnelInstalled,
  waitTunnel,
} from "../lib/tunnel.js";
import { createTestEnv, fakeSystem } from "./helpers.js";

const HOST = "abc-def.trycloudflare.com";

/**
 * Server metrics cloudflared palsu.
 * @param {{ ready?: number | (() => number), body?: string }} [options]
 */
function metrics({ ready = 200, body = JSON.stringify({ hostname: HOST }) } = {}) {
  /** @type {string[]} */
  const urls = [];
  const fetchFn = /** @type {typeof fetch} */ (
    async (url) => {
      urls.push(String(url));
      if (String(url).endsWith("/ready")) return new Response("{}", { status: typeof ready === "function" ? ready() : ready });
      return new Response(body, { status: 200 });
    }
  );
  return { fetchFn, urls };
}

/** System palsu yang mencatat lama tiap sleep. */
function sleepingSystem() {
  const fake = fakeSystem();
  /** @type {number[]} */
  const sleeps = [];
  fake.sys.sleep = async (ms) => {
    sleeps.push(ms);
  };
  return { ...fake, sleeps };
}

describe("konstanta tunnel", () => {
  it("port, alamat metrics, dan nama unit", () => {
    assert.equal(TUNNEL_PORT, 461);
    assert.equal(TUNNEL_METRICS_PORT, 462);
    assert.equal(TUNNEL_METRICS_URL, "http://127.0.0.1:462");
    assert.equal(TUNNEL_UNIT, "shiplite-tunnel.service");
    // Di bawah 1024: kernel menolak app (tanpa CAP_NET_BIND_SERVICE) yang mencoba merebutnya.
    assert.ok(TUNNEL_PORT < 1024 && TUNNEL_METRICS_PORT < 1024);
  });
});

describe("readTunnel", () => {
  it("/ready 200 + hostname valid = hidup", async () => {
    const { fetchFn, urls } = metrics();
    assert.deepEqual(await readTunnel(fetchFn), { host: HOST, ready: true });
    assert.deepEqual(urls.sort(), ["http://127.0.0.1:462/quicktunnel", "http://127.0.0.1:462/ready"]);
  });

  it("/ready 503: hostname tetap dilaporkan, tidak hidup", async () => {
    assert.deepEqual(await readTunnel(metrics({ ready: 503 }).fetchFn), { host: HOST, ready: false });
  });

  it("fetch gagal, JSON rusak, atau hostname tidak valid = tidak ada tunnel", async () => {
    const none = { host: null, ready: false };
    const refused = /** @type {typeof fetch} */ (
      async () => {
        throw new TypeError("fetch failed");
      }
    );
    assert.deepEqual(await readTunnel(refused), none);
    const bodies = [
      "bukan json",
      "null",
      "{}",
      JSON.stringify({ hostname: "" }),
      JSON.stringify({ hostname: "evil.example.com" }),
      JSON.stringify({ hostname: `${HOST}.example.com` }),
      JSON.stringify({ hostname: [HOST] }),
    ];
    for (const body of bodies) assert.deepEqual(await readTunnel(metrics({ body }).fetchFn), none, body);
  });

  it("batas waktu berlaku untuk seluruh panggilan", async () => {
    /** @type {Set<AbortSignal>} */
    const signals = new Set();
    const hanging = /** @type {typeof fetch} */ (
      (_url, init) => {
        const signal = /** @type {AbortSignal} */ (init?.signal);
        signals.add(signal);
        return new Promise((_resolve, reject) => signal.addEventListener("abort", () => reject(signal.reason)));
      }
    );
    // Timer AbortSignal.timeout tidak menahan event loop; fetch sungguhan ditahan socket-nya.
    const keepAlive = setTimeout(() => {}, 5000);
    try {
      assert.deepEqual(await readTunnel(hanging, 20), { host: null, ready: false });
    } finally {
      clearTimeout(keepAlive);
    }
    assert.equal(signals.size, 1);
  });
});

describe("readTunnel: jawaban metrics dibatasi", () => {
  /** @type {http.Server[]} */
  const servers = [];
  afterEach(() => {
    for (const server of servers.splice(0)) {
      server.closeAllConnections();
      server.close();
    }
  });
  /**
   * Server HTTP sungguhan di port acak, dan fetch yang mengarahkan alamat metrics ke situ.
   * @param {http.RequestListener} handler
   */
  async function serve(handler) {
    const server = http.createServer(handler);
    servers.push(server);
    await new Promise((resolve) => server.listen(0, "127.0.0.1", () => resolve(null)));
    const base = `http://127.0.0.1:${/** @type {import("node:net").AddressInfo} */ (server.address()).port}`;
    return { base, fetchFn: /** @type {typeof fetch} */ ((url, init) => fetch(String(url).replace(TUNNEL_METRICS_URL, base), init)) };
  }

  it("body dibaca paling banyak 4 KB; lebih panjang = tidak ada tunnel", async () => {
    const json = JSON.stringify({ hostname: HOST });
    assert.deepEqual(await readTunnel(metrics({ body: json.padEnd(4096) }).fetchFn), { host: HOST, ready: true });
    assert.deepEqual(await readTunnel(metrics({ body: json.padEnd(4097) }).fetchFn), { host: null, ready: false });
  });

  it("body tanpa akhir: berhenti jauh sebelum batas waktu, sambungan diputus", async () => {
    let sent = 0;
    const { fetchFn } = await serve((req, res) => {
      if (req.url === "/ready") return void res.end("{}");
      const chunk = Buffer.alloc(64 * 1024, 32);
      const more = () => {
        while (!res.destroyed) {
          sent += chunk.length;
          if (!res.write(chunk)) return void res.once("drain", more);
        }
      };
      more();
    });
    assert.deepEqual(await readTunnel(fetchFn, 5000), { host: null, ready: false });
    assert.ok(sent < 32 * 1024 * 1024, `${sent} byte terkirim`);
  });

  it("redirect tidak diikuti", async () => {
    let hits = 0;
    const other = await serve((_req, res) => {
      hits += 1;
      res.end(JSON.stringify({ hostname: HOST }));
    });
    const { fetchFn } = await serve((req, res) => res.writeHead(302, { location: `${other.base}${req.url}` }).end());
    assert.deepEqual(await readTunnel(fetchFn), { host: null, ready: false });
    assert.equal(hits, 0);
  });
});

describe("waitTunnel", () => {
  it("mengembalikan host begitu tunnel siap", async () => {
    const { sys, sleeps } = sleepingSystem();
    let checks = 0;
    const { fetchFn } = metrics({ ready: () => (++checks < 3 ? 503 : 200) });
    assert.equal(await waitTunnel({ sys, fetch: fetchFn }), HOST);
    assert.deepEqual(sleeps, [2000, 2000]);
  });

  it("tidak pernah siap: null setelah batas waktu", async () => {
    const { sys, sleeps } = sleepingSystem();
    assert.equal(await waitTunnel({ sys, fetch: metrics({ ready: 503 }).fetchFn }, 6000), null);
    assert.equal(
      sleeps.reduce((a, b) => a + b, 0),
      6000,
    );
  });
});

describe("layanan tunnel", () => {
  /** @type {ReturnType<typeof createTestEnv>} */
  let env;
  beforeEach(() => {
    env = createTestEnv();
  });
  afterEach(() => env.cleanup());

  it("tunnelInstalled: tergantung ada tidaknya cloudflared", () => {
    assert.equal(env.paths.cloudflaredBin, path.join(env.root, "usr", "bin", "cloudflared"));
    assert.equal(tunnelInstalled(env.paths), false);
    fs.mkdirSync(path.dirname(env.paths.cloudflaredBin), { recursive: true });
    fs.writeFileSync(env.paths.cloudflaredBin, "");
    assert.equal(tunnelInstalled(env.paths), true);
  });

  it("startTunnel: enable --now; gagal = error", () => {
    const { sys, calls } = fakeSystem();
    startTunnel(sys);
    assert.deepEqual(calls, ["systemctl enable --now shiplite-tunnel.service"]);
    const broken = fakeSystem({ runHook: () => ({ status: 1, stdout: "", stderr: "unit rusak" }) });
    assert.throws(() => startTunnel(broken.sys), /unit rusak/);
  });

  it("stopTunnel tanpa file unit tidak menjalankan systemctl", () => {
    const { sys, calls } = fakeSystem();
    stopTunnel(env.paths, sys);
    assert.deepEqual(calls, []);
  });

  it("stopTunnel dengan file unit: disable --now; gagal = error", () => {
    fs.mkdirSync(env.paths.systemdDir, { recursive: true });
    fs.writeFileSync(path.join(env.paths.systemdDir, TUNNEL_UNIT), "");
    const { sys, calls } = fakeSystem();
    stopTunnel(env.paths, sys);
    assert.deepEqual(calls, ["systemctl disable --now shiplite-tunnel.service"]);
    const broken = fakeSystem({ runHook: () => ({ status: 1, stdout: "", stderr: "gagal stop" }) });
    assert.throws(() => stopTunnel(env.paths, broken.sys), /gagal stop/);
  });
});

describe("unit shiplite-tunnel.service", () => {
  it("memakai port loopback, user dinamis, dan selalu dinyalakan ulang", () => {
    const lines = fs.readFileSync(new URL(`../systemd/${TUNNEL_UNIT}`, import.meta.url), "utf8").split("\n");
    for (const line of [
      `ExecStart=/usr/bin/cloudflared tunnel --config /dev/null --no-autoupdate --url http://127.0.0.1:${TUNNEL_PORT} --metrics 127.0.0.1:${TUNNEL_METRICS_PORT}`,
      "DynamicUser=yes",
      "Restart=always",
      "RestartSec=15",
      "StartLimitIntervalSec=0",
    ]) {
      assert.ok(lines.includes(line), line);
    }
  });

  it("pengamanan: proses yang menerima lalu lintas internet dibatasi", () => {
    const lines = fs.readFileSync(new URL(`../systemd/${TUNNEL_UNIT}`, import.meta.url), "utf8").split("\n");
    for (const line of [
      "MemoryMax=128M",
      "NoNewPrivileges=yes",
      "ProtectSystem=strict",
      "ProtectHome=yes",
      "PrivateTmp=yes",
      "AmbientCapabilities=CAP_NET_BIND_SERVICE",
      "CapabilityBoundingSet=CAP_NET_BIND_SERVICE",
      "PrivateDevices=yes",
      "ProtectKernelTunables=yes",
      "ProtectKernelModules=yes",
      "ProtectKernelLogs=yes",
      "ProtectControlGroups=yes",
      "ProtectClock=yes",
      "ProtectProc=invisible",
      "RestrictNamespaces=yes",
      "RestrictRealtime=yes",
      "LockPersonality=yes",
      "SystemCallArchitectures=native",
      "RestrictAddressFamilies=AF_INET AF_INET6 AF_UNIX AF_NETLINK",
    ]) {
      assert.ok(lines.includes(line), line);
    }
  });

  it("keeps the GitHub callback address, which carries sign-in codes, out of the journal", () => {
    const lines = fs.readFileSync(new URL(`../systemd/${TUNNEL_UNIT}`, import.meta.url), "utf8").split("\n");
    assert.ok(lines.indexOf("LogFilterPatterns=~/github/callback") > lines.indexOf("[Service]"));
  });
});
