// @ts-check
// After a deployment or a new panel domain has created a DNS record: wait until the zone's own name servers know it,
// before Caddy asks for a certificate. Let's Encrypt looks the name up at once; when that is too early the order fails,
// and Caddy tries again only after a minute. Only the name servers of the zone are asked about the name: a public resolver
// would remember for a long time that it does not exist.
import { Resolver } from "node:dns/promises";

/** @typedef {import("./system.js").System} System */

/** With servers that stop answering it takes about 48 seconds at worst: their addresses, the first round, and the last one. */
const WAIT_MS = 30_000;
/** For an old answer that looks like the new one. */
const UNCLEAR_MS = 5_000;
const PAUSE_MS = 1_000;
/** The second try waits twice as long, so a server that does not answer costs about 3 seconds. */
const QUERY = { timeout: 1_000, tries: 2 };

/**
 * @typedef {object} NameServers (replaced in tests)
 * @property {(host: string) => Promise<string[]>} addresses IPv4 addresses of a name server; [] = unknown
 * @property {(address: string, name: string) => Promise<string[] | null>} ask A records that one server has for a name;
 *   [] = none, null = no useful answer
 */

/** @type {NameServers} */
export const realNameServers = {
  addresses: (host) => new Resolver(QUERY).resolve4(host).catch(() => []),
  async ask(address, name) {
    // A new one for every question: a Resolver can remember answers.
    const resolver = new Resolver(QUERY);
    resolver.setServers([address]);
    try {
      return await resolver.resolve4(name);
    } catch (error) {
      return ["ENOTFOUND", "ENODATA"].includes(/** @type {NodeJS.ErrnoException} */ (error).code ?? "") ? [] : null;
    }
  },
};

/**
 * @typedef {object} FreshRecord
 * @property {string} name
 * @property {string[]} nameServers
 * @property {string[]} before addresses that were answered for this name until now, also by a wildcard
 * @property {boolean} [unclear] the old answer can be the same as the new one (addresses of Cloudflare) or is not known: an
 *   answer counts only after a few seconds
 */

/**
 * Never fails: at worst the certificate comes later. Its messages are in the log of a deployment, so without addresses.
 * @param {System} sys
 * @param {FreshRecord[]} records
 * @param {NameServers} [servers]
 */
export async function waitForRecords(sys, records, servers = realNameServers) {
  const start = sys.monotonic();
  const passed = () => sys.monotonic() - start;
  const names = (/** @type {{ name: string }[]} */ list) => list.map(({ name }) => name).join(", ");
  const hosts = [...new Set(records.flatMap(({ nameServers }) => nameServers))];
  const addresses = new Map(await Promise.all(hosts.map(async (host) => /** @type {const} */ ([host, await servers.addresses(host)]))));

  /** @param {{ name: string, before: string[], unclear?: boolean, ask: string[] }} record */
  const check = async ({ name, before, unclear = false, ask }) => {
    const tooEarly = unclear && passed() < UNCLEAR_MS;
    const answers = await Promise.all(ask.map(async (address) => ({ address, ips: await servers.ask(address, name) })));
    const useful = answers.flatMap(({ address, ips }) => (ips === null ? [] : [{ address, ips }]));
    const known = !tooEarly && useful.length > 0 && useful.every(({ ips }) => ips.length > 0 && !ips.some((ip) => before.includes(ip)));
    return { name, before, unclear, ask: useful.map(({ address }) => address), known };
  };

  const first = await Promise.all(
    records.map(({ name, nameServers, before, unclear }) => check({ name, before, unclear, ask: [...new Set(nameServers.flatMap((host) => addresses.get(host) ?? []))] })),
  );
  const silent = first.filter(({ ask }) => ask.length === 0);
  if (silent.length > 0) {
    sys.log(`[dns] ${names(silent)}: server nama zona tidak dapat ditanyai dari server ini (port 53 mungkin ditutup). Proses dilanjutkan tanpa menunggu record`);
  }
  let waiting = first.filter(({ ask, known }) => ask.length > 0 && !known);
  if (waiting.length === 0) return;

  sys.log(`[dns] menunggu record ${names(waiting)} dikenal server nama zona (paling lama ${WAIT_MS / 1000} detik)`);
  while (passed() < WAIT_MS) {
    await sys.sleep(PAUSE_MS);
    // The servers of the first round: one that is silent for a moment is asked again.
    const again = await Promise.all(waiting.map(async (record) => ({ ...record, known: (await check(record)).known })));
    waiting = again.filter(({ known }) => !known);
    if (waiting.length === 0) {
      sys.log(`[dns] record sudah dikenal server nama zona (${Math.round(passed() / 1000)} detik)`);
      return;
    }
  }
  sys.log(`[dns] ⚠ ${names(waiting)}: belum dikenal server nama zona setelah ${WAIT_MS / 1000} detik. Proses dilanjutkan; sertifikat HTTPS dapat terbit beberapa menit lebih lambat`);
}
