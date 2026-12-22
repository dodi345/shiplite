import { type ChildProcess, spawn } from "node:child_process";
import { EventEmitter, once } from "node:events";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import net, { type AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, expect, it, vi } from "vitest";
import { SESSION_COOKIE } from "../src/http/context.js";
import { openStore } from "../src/store.js";

// Proses panel sungguhan (src/index.ts) dengan agent palsu yang tidak pernah menjawab.

const PANEL = fileURLToPath(new URL("..", import.meta.url));
let dir = "";
let agent: net.Server | null = null;
let child: ChildProcess | null = null;

afterEach(() => {
  child?.kill("SIGKILL");
  agent?.close();
  if (dir) rmSync(dir, { recursive: true, force: true });
});

async function freePort(): Promise<number> {
  const server = net.createServer().listen(0, "127.0.0.1");
  await once(server, "listening");
  const { port } = server.address() as AddressInfo;
  server.close();
  await once(server, "close");
  return port;
}

/** Dimuat sebelum panel: cetak setiap batas tunggu socket yang dipasang. */
const TIMEOUT_SPY = `data:text/javascript,${encodeURIComponent(`
import net from "node:net";
const original = net.Socket.prototype.setTimeout;
net.Socket.prototype.setTimeout = function (ms, ...rest) {
  console.log("batas-tunggu:" + ms);
  return original.call(this, ms, ...rest);
};`)}`;

/** Panel sungguhan yang sudah mendengarkan, dengan satu sesi admin yang sah. */
async function startPanel(nodeArgs: string[] = []) {
  dir = mkdtempSync(path.join(tmpdir(), "panel-stop-"));
  const database = path.join(dir, "panel.db");
  const store = openStore(database);
  store.upsertUser("admin", "hash", "JBSWY3DPEHPK3PXP");
  const { token } = store.createSession(store.findUser("admin")?.id ?? 0, 1);
  store.close();

  const socketPath = path.join(dir, "agent.sock");
  const requests = new EventEmitter();
  agent = net.createServer((socket) => {
    socket.on("error", () => {});
    socket.on("data", (chunk) => {
      const { op, actor } = JSON.parse(String(chunk)) as { op: string; actor: string };
      requests.emit(`${actor}:${op}`);
    });
  });
  agent.listen(socketPath);

  const port = await freePort();
  const panel = spawn(
    process.execPath,
    ["--disable-warning=ExperimentalWarning", ...nodeArgs, "--import", "tsx", "src/index.ts"],
    {
      cwd: PANEL,
      env: {
        PATH: process.env.PATH,
        WEB_PORT: String(port),
        DATABASE_PATH: database,
        AGENT_SOCKET: socketPath,
        PANEL_DOORS_FILE: path.join(dir, "doors.json"),
      },
      stdio: ["ignore", "pipe", "pipe"],
    },
  );
  child = panel;
  let output = "";
  panel.stderr.on("data", (chunk) => {
    output += chunk;
  });
  await new Promise<void>((resolve, reject) => {
    panel.stdout.on("data", (chunk) => {
      output += chunk;
      if (output.includes("mendengarkan di")) resolve();
    });
    panel.once("exit", () => reject(new Error(`panel tidak menyala:\n${output}`)));
  });
  /** Permintaan yang menunggu agent; selesai dengan status HTTP atau "terputus". */
  const askLogs = () =>
    fetch(`http://127.0.0.1:${port}/api/apps/tools/logs`, {
      headers: { cookie: `${SESSION_COOKIE}=${token}` },
    }).then(
      (response) => `HTTP ${response.status}`,
      () => "terputus",
    );
  return { panel, database, requests, askLogs, output: () => output };
}

it("SIGTERM saat permintaan masih menunggu agent: proses keluar ≤ 3 detik dan database tertutup", {
  timeout: 90_000,
}, async () => {
  const { panel, database, requests, askLogs } = await startPanel();
  const exited = once(panel, "exit");
  const waiting = once(requests, "admin:logs");
  const request = askLogs();
  await waiting;
  expect(existsSync(`${database}-wal`)).toBe(true);

  const stopAt = performance.now();
  panel.kill("SIGTERM");
  const late = setTimeout(() => panel.kill("SIGKILL"), 10_000);
  const [exitCode, signal] = await exited;
  clearTimeout(late);
  expect({ exitCode, signal }).toEqual({ exitCode: 0, signal: null });
  expect(performance.now() - stopAt).toBeLessThan(3_000);
  expect(await request).toBe("terputus");
  // SQLite menghapus berkas -wal saat koneksi terakhir ditutup dengan benar.
  expect(existsSync(`${database}-wal`)).toBe(false);
});

it("batas tunggu agent: monitor 120 detik, permintaan pengguna 300 detik", {
  timeout: 90_000,
}, async () => {
  const { requests, askLogs, output } = await startPanel(["--import", TIMEOUT_SPY]);
  // Putaran monitor pertama 5 detik setelah panel menyala.
  await once(requests, "monitor:list");
  await vi.waitFor(() => expect(output()).toContain("batas-tunggu:120000\n"));
  expect(output()).not.toContain("batas-tunggu:300000\n");
  const waiting = once(requests, "admin:logs");
  void askLogs();
  await waiting;
  await vi.waitFor(() => expect(output()).toContain("batas-tunggu:300000\n"));
});
