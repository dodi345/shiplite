import { mkdtempSync, rmSync } from "node:fs";
import net from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { AgentError, createAgent, panelDoorsSchema } from "../src/agent.js";
import { parseMeminfo, parseUpdates } from "../src/system.js";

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
});

describe("jawaban panel-doors", () => {
  it("tunnel dibaca; engine lama tanpa kolom itu = tertutup; bentuk salah ditolak", () => {
    const view = { ip: null, ipOpen: false, domain: null, access: null, dnsAuto: false };
    expect(panelDoorsSchema.parse({ ...view, tunnel: true }).tunnel).toBe(true);
    expect(panelDoorsSchema.parse(view).tunnel).toBe(false);
    expect(panelDoorsSchema.safeParse({ ...view, tunnel: "ya" }).success).toBe(false);
  });
});
