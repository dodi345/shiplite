import http from "node:http";
import net from "node:net";
import { afterEach, describe, expect, it } from "vitest";
import { checkCert, checkHealth, cpuUsage, parseProcStat, probeSite } from "../src/probe.js";

const servers: net.Server[] = [];
afterEach(() => {
  for (const server of servers.splice(0)) server.close();
});

async function listen(server: net.Server): Promise<number> {
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  return (server.address() as net.AddressInfo).port;
}

/** Port yang (hampir pasti) tidak ada yang mendengarkan. */
async function closedPort(): Promise<number> {
  const server = net.createServer();
  const port = await listen(server);
  servers.pop();
  await new Promise<void>((resolve) => server.close(() => resolve()));
  return port;
}

describe("CPU dari /proc/stat", () => {
  it("idle = idle + iowait; total = 8 kolom pertama", () => {
    const times = parseProcStat(
      "cpu  100 0 50 800 50 0 0 0 0 0\ncpu0 100 0 50 800 50 0 0 0 0 0\nintr 1\n",
    );
    expect(times).toEqual({ idle: 850, total: 1000 });
    expect(parseProcStat("intr 1\n")).toBeNull();
  });

  it("pemakaian di antara dua bacaan; tidak bisa dihitung → null", () => {
    expect(cpuUsage({ idle: 850, total: 1000 }, { idle: 925, total: 1100 })).toBeCloseTo(0.25);
    expect(cpuUsage(null, { idle: 1, total: 2 })).toBeNull();
    expect(cpuUsage({ idle: 1, total: 2 }, { idle: 1, total: 2 })).toBeNull();
  });
});

describe("pemeriksaan jaringan lokal", () => {
  it("health check: status HTTP; redirect tidak diikuti; port mati = 0", async () => {
    const port = await listen(
      http.createServer((req, res) => {
        if (req.url === "/api/health") res.writeHead(200).end("ok");
        else res.writeHead(302, { location: "/lain" }).end();
      }),
    );
    expect((await checkHealth(port, "/api/health")).status).toBe(200);
    expect((await checkHealth(port, "/")).status).toBe(302);
    expect((await checkHealth(await closedPort(), "/")).status).toBe(0);
  });

  it("situs lewat Caddy dan sertifikat: koneksi ditolak → status 0 / error, tanpa melempar", async () => {
    const port = await closedPort();
    expect((await probeSite("situs.example.test", "/", { port })).status).toBe(0);
    expect(await checkCert("situs.example.test", { port })).toEqual({
      validTo: null,
      issuer: null,
      error: "ECONNREFUSED",
    });
  });

  it("TLS gagal (server bukan TLS) → error, bukan menggantung", async () => {
    const port = await listen(net.createServer((socket) => socket.end("bukan tls\n")));
    const result = await checkCert("situs.example.test", { port, timeoutMs: 2_000 });
    expect(result.validTo).toBeNull();
    expect(result.error).not.toBeNull();
  });
});
