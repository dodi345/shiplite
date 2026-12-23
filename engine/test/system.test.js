// @ts-check
import assert from "node:assert/strict";
import http from "node:http";
import net from "node:net";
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
