// @ts-check
import assert from "node:assert/strict";
import dgram from "node:dgram";
import { afterEach, describe, it } from "node:test";
import { realNameServers, waitForRecords } from "../lib/dns-wait.js";
import { fakeSystem } from "./helpers.js";

const EDGE = "192.0.2.80";
const OLD = "198.51.100.20";
const HOSTS = ["ada.ns.example.test", "bob.ns.example.test"];
const ADDRESSES = /** @type {Record<string, string[]>} */ ({ [HOSTS[0] ?? ""]: ["192.0.2.1", "192.0.2.2"], [HOSTS[1] ?? ""]: ["192.0.2.3"] });

/**
 * @param {(address: string, name: string, round: number) => string[] | null} answer
 * @returns {{ servers: import("../lib/dns-wait.js").NameServers, asked: string[] }} asked: "<address> <name>"
 */
function fakeServers(answer) {
  /** @type {string[]} */
  const asked = [];
  return {
    asked,
    servers: {
      addresses: async (host) => ADDRESSES[host] ?? [],
      ask: async (address, name) => {
        const question = `${address} ${name}`;
        asked.push(question);
        return answer(address, name, asked.filter((one) => one === question).length);
      },
    },
  };
}

/** @param {string} name @param {string[]} [before] */
const record = (name, before = []) => ({ name, nameServers: HOSTS, before });

describe("waitForRecords", () => {
  it("waits until every name server of the zone knows every record", async () => {
    const fake = fakeSystem();
    const { servers, asked } = fakeServers((address, name, round) => (round >= (name.startsWith("a.") ? 1 : address === "192.0.2.3" ? 4 : 2) ? [EDGE] : []));
    await waitForRecords(fake.sys, [record("a.example.com"), record("b.example.com")], servers);
    assert.equal(asked.filter((one) => one === "192.0.2.3 b.example.com").length, 4);
    assert.equal(asked.filter((one) => one.endsWith(" a.example.com")).length, 3, "known in the first round: not asked again");
    assert.equal(fake.logs.length, 2);
    assert.match(fake.logs[0] ?? "", /^\[dns\] menunggu record b\.example\.com /);
    assert.match(fake.logs[1] ?? "", /^\[dns\] record sudah dikenal/);
  });

  it("known at once: no line in the log and no pause", async () => {
    const fake = fakeSystem();
    fake.sys.sleep = async () => assert.fail("must not sleep");
    await waitForRecords(fake.sys, [record("a.example.com")], fakeServers(() => [EDGE]).servers);
    assert.deepEqual(fake.logs, []);
  });

  it("a changed record counts when the old address is gone", async () => {
    const { servers, asked } = fakeServers((_address, _name, round) => (round < 3 ? [OLD] : [EDGE]));
    await waitForRecords(fakeSystem().sys, [record("a.example.com", [OLD])], servers);
    assert.equal(asked.length, 9);
  });

  it("gives up after 30 seconds with a plain warning, without addresses", async () => {
    const fake = fakeSystem();
    let clock = 0;
    fake.sys.monotonic = () => clock;
    fake.sys.now = () => new Date(-clock); // the clock of the server is set back meanwhile
    fake.sys.sleep = async (ms) => void (clock += ms);
    await waitForRecords(fake.sys, [record("a.example.com", [OLD])], fakeServers(() => [OLD]).servers);
    assert.equal(clock, 30_000);
    assert.match(fake.logs.at(-1) ?? "", /^\[dns\] ⚠ a\.example\.com: .*30 detik.*Proses dilanjutkan/);
    assert.doesNotMatch(fake.logs.join("\n"), /\d+\.\d+\.\d+\.\d+/);
  });

  it("no answer from any name server: goes on at once", async () => {
    const fake = fakeSystem();
    fake.sys.sleep = async () => assert.fail("must not sleep");
    const { servers, asked } = fakeServers(() => null);
    await waitForRecords(fake.sys, [record("a.example.com")], servers);
    assert.equal(asked.length, 3);
    assert.equal(fake.logs.length, 1);
    assert.match(fake.logs[0] ?? "", /port 53.*Proses dilanjutkan/);
  });

  it("their addresses cannot be found: goes on at once, and nobody is asked about the record", async () => {
    const fake = fakeSystem();
    const { servers, asked } = fakeServers(() => [EDGE]);
    await waitForRecords(fake.sys, [{ ...record("a.example.com"), nameServers: ["unknown.example.test"] }], servers);
    assert.deepEqual(asked, []);
    assert.match(fake.logs[0] ?? "", /Proses dilanjutkan/);
  });

  it("a server that does not answer is left out, and one that stops answering later is not taken for ready", async () => {
    const { servers, asked } = fakeServers((address, _name, round) => (address === "192.0.2.1" || round === 2 ? null : round < 4 ? [] : [EDGE]));
    await waitForRecords(fakeSystem().sys, [record("a.example.com")], servers);
    assert.equal(asked.filter((one) => one.startsWith("192.0.2.1 ")).length, 1);
    assert.equal(asked.filter((one) => one.startsWith("192.0.2.2 ")).length, 4);
  });

  it("nothing created: nobody is asked", async () => {
    const { servers, asked } = fakeServers(() => assert.fail("must not ask"));
    await waitForRecords(fakeSystem().sys, [], servers);
    assert.deepEqual(asked, []);
  });
});

describe("realNameServers.ask", () => {
  /** @type {dgram.Socket[]} */
  let sockets = [];
  afterEach(() => {
    for (const socket of sockets) socket.close();
    sockets = [];
  });

  /**
   * A DNS server for A records.
   * @param {(query: number) => { code: number, ip?: string } | null} answer null = silent
   * @returns {Promise<string>} its address
   */
  async function serve(answer) {
    const socket = dgram.createSocket("udp4");
    sockets.push(socket);
    let count = 0;
    socket.on("message", (query, { address, port }) => {
      const reply = answer(++count);
      if (reply === null) return;
      let end = 12;
      while (query[end] !== 0) end += (query[end] ?? 0) + 1;
      const head = Buffer.from(query.subarray(0, end + 5));
      head.writeUInt16BE(0x8400 | reply.code, 2);
      head.writeUInt16BE(reply.ip === undefined ? 0 : 1, 6);
      head.writeUInt32BE(0, 8);
      const data = reply.ip === undefined ? [] : [0xc0, 12, 0, 1, 0, 1, 0, 0, 1, 44, 0, 4, ...reply.ip.split(".").map(Number)];
      socket.send(Buffer.concat([head, Buffer.from(data)]), port, address);
    });
    await new Promise((done) => socket.bind(0, "127.0.0.1", () => done(null)));
    return `127.0.0.1:${socket.address().port}`;
  }

  it("addresses, no record, and no useful answer are told apart; an earlier answer is not remembered", async () => {
    const late = await serve((query) => (query === 1 ? { code: 3 } : { code: 0, ip: EDGE }));
    assert.deepEqual(await realNameServers.ask(late, "a.example.com"), []);
    assert.deepEqual(await realNameServers.ask(late, "a.example.com"), [EDGE]);
    assert.deepEqual(await realNameServers.ask(await serve(() => ({ code: 0 })), "a.example.com"), []);
    assert.equal(await realNameServers.ask(await serve(() => ({ code: 5 })), "a.example.com"), null, "refused");
  });

  it("a silent server costs a few seconds at most", async () => {
    const start = Date.now();
    assert.equal(await realNameServers.ask(await serve(() => null), "a.example.com"), null);
    assert.ok(Date.now() - start < 5000, `${Date.now() - start} ms`);
  });
});
