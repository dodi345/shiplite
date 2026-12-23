// Fakes of Cloudflare, Telegram and Discord for release/e2e-spaces.sh. The product has no setting for their addresses, so
// the test sends their real host names to this machine (/etc/hosts) and Caddy answers for them with its own authority.
//
//   serve <port> <folder>      HTTP on 127.0.0.1:<port>, told apart by the Host header; control on <folder>/control.sock
//   <action> <folder>          one control request: JSON on stdin (empty = {}), JSON answer on stdout
//
// Every person has a Cloudflare token that sees their own zones only, and a bot or a webhook of their own. What was done
// with which credentials is kept, so that the test can tell whose were used.
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { text } from "node:stream/consumers";
import { control } from "./github.mjs";

/**
 * @typedef {{ id: string, type: string, name: string, content: string, proxied: boolean, comment: string }} DnsRecord
 * @typedef {{ id: string, name: string, records: DnsRecord[] }} Zone
 * @typedef {{ token: string, zones: Zone[], bot: string, chat: string, webhook: string, messages: string[], writes: string[] }} Person
 */

/** @type {Map<string, Person>} */
const people = new Map();
/** Requests with credentials of nobody. @type {string[]} */
const strangers = [];
let lastId = 0;
const newId = () => String(++lastId).padStart(32, "0");

/** @param {string} name */
const personOf = (name) => people.get(name) ?? refuse(`nobody is called "${name}"`);
/** @param {string} message @returns {never} */
function refuse(message) {
  throw new Error(message);
}

/** @typedef {{ status: number, body: unknown }} Answer */
/** @param {unknown} result @returns {Answer} */
const success = (result) => ({ status: 200, body: { success: true, errors: [], result, result_info: { page: 1, total_pages: 1 } } });
/** @param {number} status @param {string} message @returns {Answer} */
const failure = (status, message) => ({ status, body: { success: false, errors: [{ code: status, message }], result: null } });

/** @param {string} method @param {URL} url @param {string} bearer @param {any} body @returns {Answer} */
function cloudflare(method, url, bearer, body) {
  const person = [...people.values()].find(({ token }) => token !== "" && token === bearer);
  if (person === undefined) {
    strangers.push(`cloudflare ${method} ${url.pathname}`);
    return failure(403, "Invalid access token");
  }
  const [zoneId, area, ...rest] = url.pathname.split("/").slice(4);
  if (zoneId === undefined) return success(person.zones.map(({ id, name }) => ({ id, name, status: "active" })));
  const zone = person.zones.find(({ id }) => id === zoneId);
  if (zone === undefined) return failure(403, "Unauthorized to access requested resource");
  if (area === "settings") return success({ id: "ssl", value: "strict" });
  if (area !== "dns_records") return failure(404, "Not found");
  const add = (/** @type {any} */ { type, name, content, proxied, comment }) => {
    if (zone.records.some((record) => record.name === name)) return null;
    const record = { id: newId(), type, name, content, proxied: proxied === true, comment: comment ?? "" };
    zone.records.push(record);
    return record;
  };
  if (method !== "GET") person.writes.push(zone.name);
  if (method === "GET") {
    const want = (/** @type {string} */ key) => url.searchParams.get(key)?.toLowerCase();
    const [name, comment, prefix] = ["name.exact", "comment.exact", "comment.startswith"].map(want);
    return success(
      zone.records.filter(
        (record) =>
          (name === undefined || record.name === name) &&
          (comment === undefined || record.comment.toLowerCase() === comment) &&
          (prefix === undefined || record.comment.toLowerCase().startsWith(prefix)),
      ),
    );
  }
  if (method === "POST" && rest[0] === "batch") {
    for (const { id } of body.deletes ?? []) zone.records = zone.records.filter((record) => record.id !== id);
    return success((body.posts ?? []).map(add));
  }
  if (method === "POST") {
    const record = add(body);
    return record === null ? failure(400, "A, AAAA, and CNAME records with the same name cannot coexist") : success(record);
  }
  const record = zone.records.find(({ id }) => id === rest[0]);
  if (record === undefined) return failure(404, "Record not found");
  if (method === "PATCH") return success(Object.assign(record, body));
  zone.records = zone.records.filter((other) => other !== record);
  return success({ id: record.id });
}

/** @param {URL} url @param {any} body @returns {Answer} */
function telegram(url, body) {
  const [, bot = "", method] = /^\/bot([^/]+)\/(\w+)$/.exec(url.pathname) ?? [];
  const person = [...people.values()].find((one) => one.bot !== "" && one.bot === bot);
  if (person === undefined || method !== "sendMessage" || body.chat_id !== person.chat) {
    strangers.push(`telegram ${method} to chat ${body?.chat_id}`);
    return { status: 401, body: { ok: false, description: "Unauthorized" } };
  }
  person.messages.push(body.text);
  return { status: 200, body: { ok: true, result: { message_id: person.messages.length } } };
}

/** @param {URL} url @param {any} body @returns {Answer} */
function discord(url, body) {
  const person = [...people.values()].find(({ webhook }) => webhook !== "" && webhook === `https://discord.com${url.pathname}`);
  if (person === undefined) {
    strangers.push("discord");
    return { status: 404, body: { message: "Unknown Webhook" } };
  }
  // Undo the escapes of Markdown, so that names can be searched for.
  person.messages.push(body.content.replace(/\\([\\*_~`|>])/g, "$1"));
  return { status: 200, body: {} };
}

/** @type {Record<string, (input: any) => unknown>} */
const ACTIONS = {
  /** A person with these credentials; what is left out they do not have. */
  person({ name, token = "", zones = [], bot = "", chat = "", webhook = "" }) {
    people.set(name, { token, zones: zones.map((/** @type {string} */ zone) => ({ id: newId(), name: zone, records: [] })), bot, chat, webhook, messages: [], writes: [] });
    return {};
  },
  /** From now on the token of `to` also sees this zone of `from`. */
  share({ zone, from, to }) {
    personOf(to).zones.push(personOf(from).zones.find(({ name }) => name === zone) ?? refuse(`no zone ${zone}`));
    return {};
  },
  state() {
    const seen = [...people].map(([name, { zones, messages, writes }]) => [
      name,
      { messages, writes: [...new Set(writes)].sort(), records: zones.flatMap((zone) => zone.records.map((record) => ({ zone: zone.name, ...record }))) },
    ]);
    return { strangers, people: Object.fromEntries(seen) };
  },
};

if (process.argv[1] === import.meta.filename) {
  const [command = "", ...args] = process.argv.slice(2);
  if (command === "serve") {
    const [port = "", folder = ""] = args;
    const outside = http.createServer(async (request, response) => {
      const raw = await text(request);
      const url = new URL(request.url ?? "/", `https://${request.headers.host}`);
      /** @type {Answer} */
      let answer = { status: 404, body: {} };
      try {
        const body = raw === "" ? {} : JSON.parse(raw);
        const bearer = (request.headers.authorization ?? "").replace(/^Bearer /, "");
        if (url.hostname === "api.cloudflare.com") answer = cloudflare(request.method ?? "", url, bearer, body);
        else if (url.hostname === "api.telegram.org") answer = telegram(url, body);
        else if (url.hostname === "discord.com") answer = discord(url, body);
      } catch (error) {
        answer = failure(500, error.message);
      }
      response.writeHead(answer.status, { "content-type": "application/json" }).end(JSON.stringify(answer.body));
    });
    const actions = http.createServer(async (request, response) => {
      const body = await text(request);
      try {
        const act = ACTIONS[request.url?.slice(1) ?? ""] ?? refuse(`unknown action ${request.url}`);
        response.writeHead(200).end(JSON.stringify(act(body.trim() === "" ? {} : JSON.parse(body))));
      } catch (error) {
        response.writeHead(400).end(JSON.stringify({ error: error.message }));
      }
    });
    process.umask(0o077);
    const socket = path.join(folder, "control.sock");
    fs.rmSync(socket, { force: true });
    outside.listen(Number(port), "127.0.0.1");
    actions.listen(socket, () => console.log("ready"));
  } else {
    try {
      console.log(JSON.stringify(await control(args[0] ?? "", command, fs.readFileSync(0, "utf8"))));
    } catch (error) {
      console.error(`✗ fake Cloudflare, Telegram and Discord: ${error.message}`);
      process.exitCode = 1;
    }
  }
}
