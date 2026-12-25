import { mkdtempSync, rmSync } from "node:fs";
import net from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  AgentError,
  agentAppSchema,
  createAgent,
  NoAnswer,
  panelDoorsSchema,
  spaceListSchema,
} from "../src/agent.js";
import { parseMeminfo, parseUpdates } from "../src/system.js";
import { appKind, isService } from "../web/src/format.js";

describe("statistik server", () => {
  it("meminfo (kB → byte) dan jumlah update", () => {
    expect(
      parseMeminfo("MemTotal:  984064 kB\nMemAvailable:  420000 kB\nSwapTotal: 2097148 kB\n"),
    ).toEqual({
      MemTotal: 984064 * 1024,
      MemAvailable: 420000 * 1024,
      SwapTotal: 2097148 * 1024,
    });
    expect(parseUpdates("\n12 updates can be applied immediately.\n")).toBe(12);
    expect(parseUpdates("")).toBeNull();
  });
});

describe("klien agent (socket Unix)", () => {
  let dir = "";
  let server: net.Server | null = null;
  afterEach(() => {
    server?.close();
    if (dir) rmSync(dir, { recursive: true, force: true });
  });

  async function fakeAgent(handler: (line: string, socket: net.Socket) => void) {
    dir = mkdtempSync(path.join(tmpdir(), "panel-agent-"));
    const socketPath = path.join(dir, "agent.sock");
    server = net.createServer((socket) => {
      socket.setEncoding("utf8");
      let buffer = "";
      socket.on("data", (chunk: string) => {
        buffer += chunk;
        if (buffer.includes("\n")) handler(buffer.trim(), socket);
      });
    });
    await new Promise<void>((resolve) => server?.listen(socketPath, resolve));
    return socketPath;
  }

  it("satu baris JSON keluar, satu baris JSON jawaban", async () => {
    let received: unknown;
    const socketPath = await fakeAgent((line, socket) => {
      received = JSON.parse(line);
      socket.end(`${JSON.stringify({ ok: true, data: [{ name: "grammar" }] })}\n`);
    });
    await expect(createAgent(socketPath).call({ op: "list", actor: "admin" })).resolves.toEqual([
      { name: "grammar" },
    ]);
    expect(received).toEqual({ op: "list", actor: "admin" });
  });

  it("argumen bebas diteruskan apa adanya; batas tunggu bawaan 300 detik", async () => {
    let received: unknown;
    const socketPath = await fakeAgent((line, socket) => {
      received = JSON.parse(line);
      socket.end(`${JSON.stringify({ ok: true, data: null })}\n`);
    });
    const setTimeoutSpy = vi.spyOn(net.Socket.prototype, "setTimeout");
    const request = { op: "env-set-many", name: "tools", values: { A: "1" }, restart: true };
    await createAgent(socketPath).call(request);
    expect(received).toEqual(request);
    expect(setTimeoutSpy.mock.calls.map(([ms]) => ms)).toContain(300_000);
    setTimeoutSpy.mockRestore();
  });

  it("the code of a refusal is kept", async () => {
    const refusal = { ok: false, code: "not-found", error: "aplikasi tidak ditemukan" };
    const socketPath = await fakeAgent((_line, socket) =>
      socket.end(`${JSON.stringify(refusal)}\n`),
    );
    await expect(createAgent(socketPath).call({ op: "status", name: "x" })).rejects.toMatchObject({
      message: "aplikasi tidak ditemukan",
      code: "not-found",
    });
  });

  it("penolakan agent, socket tidak ada, dan agent diam → AgentError", async () => {
    const socketPath = await fakeAgent((_line, socket) =>
      socket.end(`${JSON.stringify({ ok: false, error: "app tidak terdaftar" })}\n`),
    );
    await expect(createAgent(socketPath).call({ op: "status", name: "x" })).rejects.toThrow(
      "app tidak terdaftar",
    );
    await expect(
      createAgent(path.join(dir, "tidak-ada.sock")).call({ op: "list" }),
    ).rejects.toBeInstanceOf(AgentError);
    server?.close();
    const silent = await fakeAgent(() => {});
    await expect(createAgent(silent, 200).call({ op: "list" })).rejects.toThrow(
      "agent tidak menjawab",
    );
  });

  it("no answer is something else than a refusal", async () => {
    const call = async (onLine: Parameters<typeof fakeAgent>[0]) =>
      createAgent(await fakeAgent(onLine), 200)
        .call({ op: "job-start" })
        .then(null, (error: unknown) => error);
    const refusal = await call((_line, socket) =>
      socket.end(`${JSON.stringify({ ok: false, error: "ruang ini sedang dibekukan" })}\n`),
    );
    expect(refusal).toBeInstanceOf(AgentError);
    expect(refusal).not.toBeInstanceOf(NoAnswer);
    server?.close();
    expect(await call(() => {})).toBeInstanceOf(NoAnswer);
    server?.close();
    expect(await call((_line, socket) => socket.end())).toBeInstanceOf(NoAnswer);
    server?.close();
    expect(await call((_line, socket) => socket.end("aneh\n"))).toBeInstanceOf(NoAnswer);
    expect(
      await createAgent(path.join(dir, "tidak-ada.sock"))
        .call({ op: "list" })
        .then(null, (error: unknown) => error),
    ).toBeInstanceOf(NoAnswer);
  });
});

describe("jawaban panel-doors", () => {
  it("tunnel dibaca; engine lama tanpa kolom itu = tertutup; bentuk salah ditolak", () => {
    const view = { ip: null, ipOpen: false, domain: null, access: null, dnsAuto: false };
    expect(panelDoorsSchema.parse({ ...view, tunnel: true }).tunnel).toBe(true);
    expect(panelDoorsSchema.parse(view).tunnel).toBe(false);
    expect(panelDoorsSchema.safeParse({ ...view, tunnel: "ya" }).success).toBe(false);
  });
});

it("an engine without movePending has no interrupted move to finish", () => {
  const read = (extra: object) => agentAppSchema.parse({ name: "x", type: "node", ...extra });
  expect(read({}).movePending).toBe(false);
  expect(read({ movePending: true }).movePending).toBe(true);
  const space = { id: "main", name: "Utama", createdAt: null, frozen: false, limits: null };
  const [listed] = spaceListSchema.parse([{ ...space, apps: [{ name: "x" }] }]);
  expect(listed?.apps[0]?.movePending).toBe(false);
});

describe("tipe app", () => {
  it("php dan binary dikenal dan diperlakukan sebagai service; tipe asing = null", () => {
    const kinds = ["node", "python", "php", "binary", "static", "ruby"].map((type) => {
      const app = agentAppSchema.parse({ name: "x", type, port: type === "static" ? null : 4700 });
      return [app.type, isService(app), appKind(app)];
    });
    expect(kinds).toEqual([
      ["node", true, "Node · port 4700"],
      ["python", true, "Python · port 4700"],
      ["php", true, "PHP · port 4700"],
      ["binary", true, "Program · port 4700"],
      ["static", false, "Situs statis"],
      [null, false, "Menunggu deployment"],
    ]);
  });
});
