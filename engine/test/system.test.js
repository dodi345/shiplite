// @ts-check
import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { after, describe, it } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { realSystem } from "../lib/system.js";

it("realSystem memberi server yang jauh waktu untuk tersambung (bawaan Node 250 ms per percobaan)", () => {
  net.setDefaultAutoSelectFamilyAttemptTimeout(250);
  realSystem();
  assert.equal(net.getDefaultAutoSelectFamilyAttemptTimeout(), 3000);
});

describe("httpStatus", () => {
  const { httpStatus } = realSystem();
  /** @type {http.Server[]} */
  const servers = [];
  after(() => {
    for (const server of servers) server.close().closeAllConnections();
  });

  /** A server, and how its answers ended. @param {(res: http.ServerResponse) => void} answer */
  async function serve(answer) {
    const seen = { whole: 0, cutOff: 0 };
    const server = http.createServer((_, res) => {
      res.on("close", () => {
        if (res.writableFinished) seen.whole += 1;
        else seen.cutOff += 1;
      });
      answer(res);
    });
    servers.push(server);
    await new Promise((resolve) => server.listen(0, "127.0.0.1", () => resolve(undefined)));
    const { port } = /** @type {net.AddressInfo} */ (server.address());
    const ask = async (timeoutMs = 10_000) => {
      const start = performance.now();
      const status = await httpStatus(`http://127.0.0.1:${port}/`, timeoutMs);
      return { status, ms: performance.now() - start };
    };
    /** The server hears a little later that a connection has ended. */
    const closed = async () => {
      for (let i = 0; i < 100 && seen.whole + seen.cutOff === 0; i += 1) await sleep(20);
      return seen;
    };
    return { ask, closed };
  }

  it("a long answer is read to its end: a server that is cut off writes that in the log of the app", async () => {
    // As the error page of a framework: much more than fits in the buffers of a connection.
    const { ask, closed } = await serve((res) => res.writeHead(500, { "content-type": "text/html" }).end("x".repeat(8 * 1024 * 1024)));
    assert.equal((await ask()).status, 500);
    assert.deepEqual(await closed(), { whole: 1, cutOff: 0 });
  });

  it("an answer without an end does not keep it: about a second, or ten megabytes", async () => {
    const slow = await serve((res) => {
      const timer = setInterval(() => res.write("data: x\n\n"), 50);
      res.on("close", () => clearInterval(timer));
    });
    const { status, ms } = await slow.ask();
    assert.equal(status, 200);
    assert.ok(ms < 5_000, `${ms} ms`);
    assert.equal((await slow.closed()).cutOff, 1);

    let sent = 0;
    const chunk = Buffer.alloc(1024 * 1024);
    const fast = await serve((res) => {
      const more = () => {
        while (!res.destroyed && res.write(chunk)) sent += chunk.length;
        sent += chunk.length;
      };
      res.on("drain", more);
      more();
    });
    assert.equal((await fast.ask()).status, 200);
    assert.equal((await fast.closed()).cutOff, 1);
    assert.ok(sent < 64 * 1024 * 1024, `${sent} bytes`);
  });

  it("the status counts, also when the rest never comes; the time limit is for both together", async () => {
    const stuck = await serve((res) => res.writeHead(200).write("x"));
    const { status, ms } = await stuck.ask(200);
    assert.equal(status, 200);
    assert.ok(ms < 900, `${ms} ms`);
    const broken = await serve((res) => res.writeHead(503, { "content-length": "100" }).write("x", () => res.destroy()));
    assert.equal((await broken.ask()).status, 503);
    const empty = await serve((res) => res.writeHead(204).end());
    assert.equal((await empty.ask()).status, 204);
    const silent = await serve(() => {});
    assert.equal((await silent.ask(200)).status, 0);
  });
});

describe("pipe", () => {
  const { pipe } = realSystem();
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "shiplite-pipe-"));
  after(() => fs.rmSync(dir, { recursive: true, force: true }));
  /** @param {number} megabytes */
  const many = async function* (megabytes) {
    for (let i = 0; i < megabytes; i += 1) yield Buffer.alloc(1024 * 1024, "x");
  };

  it("writes input of any size and keeps the output in a file of its own, 600", async () => {
    const output = path.join(dir, "copy");
    assert.deepEqual(await pipe("sh", ["-c", "cat; echo klaar >&2"], { source: many(20), output }), { status: 0, stdout: "", stderr: "klaar\n" });
    const { size, mode } = fs.statSync(output);
    assert.deepEqual([size, mode & 0o777], [20 * 1024 * 1024, 0o600]);
    // Never over a file that is there, or through a link.
    await assert.rejects(pipe("echo", ["x"], { output }), { code: "EEXIST" });
    assert.equal(fs.statSync(output).size, size);
    fs.symlinkSync(path.join(dir, "elsewhere"), path.join(dir, "link"));
    await assert.rejects(pipe("echo", ["x"], { output: path.join(dir, "link") }));
    assert.ok(!fs.existsSync(path.join(dir, "elsewhere")));
  });

  it("keeps the start of stdout and the end of stderr, 64 KB each", async () => {
    const { stdout, stderr } = await pipe("sh", ["-c", "for w in begin end; do echo $w; echo $w >&2; head -c 200000 /dev/zero | tr '\\0' x; head -c 200000 /dev/zero | tr '\\0' y >&2; done; echo last >&2"]);
    assert.deepEqual([stdout.length, stderr.length], [65536, 65536]);
    assert.ok(stdout.startsWith("begin\n") && stderr.endsWith("last\n"));
  });

  it("the command may stop reading; its own exit code counts", async () => {
    assert.equal((await pipe("sh", ["-c", "head -c 1 >/dev/null; exit 3"], { source: many(20) })).status, 3);
    assert.equal((await pipe("/does/not/exist", [], { source: many(1) })).status, 127);
    assert.equal((await pipe("sh", ["-c", "kill -9 $$"])).status, 1);
  });

  it("a source that breaks off is an error, never the end of the input", async () => {
    const output = path.join(dir, "half");
    const source = (async function* () {
      yield "begin";
      await sleep(50);
      throw new Error("connection lost");
    })();
    await assert.rejects(pipe("cat", [], { source, output }), /connection lost/);
    assert.ok(!fs.existsSync(output));
  });

  it("a source that breaks off: `stop` is done before the command sees the end of its input", async () => {
    const seen = path.join(dir, "seen");
    /** @type {string[]} */
    const before = [];
    const source = (async function* () {
      yield "begin";
      throw new Error("connection lost");
    })();
    const stop = async () => {
      await sleep(200);
      before.push(fs.existsSync(seen) ? "after the end" : "before the end");
    };
    // As systemd-run: it is not the program itself, so it lives on until the program has ended.
    await assert.rejects(pipe("sh", ["-c", `cat >/dev/null; touch '${seen}'`], { source, stop }), /connection lost/);
    assert.deepEqual(before, ["before the end"]);
    /** @type {string[]} */
    const calls = [];
    assert.equal((await pipe("cat", [], { source: many(1), output: path.join(dir, "whole"), stop: async () => void calls.push("stop") })).status, 0);
    assert.deepEqual(calls, []);
  });

  it("a source that breaks off and a `stop` that fails: the command never sees the end of its input", async () => {
    const [output, seen] = [path.join(dir, "open"), path.join(dir, "status")];
    const source = (async function* () {
      yield "begin";
      throw new Error("connection lost");
    })();
    const stop = () => Promise.reject(new Error("no systemd"));
    // Its own time limit ends it: 124. At the end of the input it would be 0.
    await assert.rejects(pipe("sh", ["-c", `timeout 1 cat; echo $? >'${seen}'`], { source, output, stop }), /connection lost/);
    assert.deepEqual([fs.readFileSync(seen, "utf8"), fs.existsSync(output)], ["124\n", false]);
  });
});
