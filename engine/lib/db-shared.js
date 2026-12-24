// @ts-check
// Which databases Shiplite has already, over all spaces. Two records of one database are dangerous: removing the first drops
// what the second one uses. So a new record or a restore never gets one that is known, and nothing that another record
// can log in to is dropped.
import net from "node:net";
import os from "node:os";
import { lookup } from "node:dns/promises";
import { readDatabases } from "./databases.js";
import { testConnection } from "./db-probe.js";
import { DeployError } from "./errors.js";
import { connectionSpace, readSpaces, spacePaths } from "./spaces.js";

/** @typedef {import("./databases.js").Connection} Connection */
/** @typedef {import("./databases.js").Database} Database */
/** @typedef {import("./databases.js").Context} Context */

const LOCAL_NAMES = ["localhost", "localhost.localdomain", "ip6-localhost", "ip6-loopback"];
/** Where the services are that Shiplite installed (createDatabase). */
const SERVICE_HOST = "127.0.0.1";
/** A user that createDatabase made: nobody else has one of that name. */
const MADE_USER_RE = /^u_[a-z0-9]{12}$/;

/** One spelling for an address: 127.1 and ::ffff:127.0.0.1 are 127.0.0.1. @param {string} host */
function plainHost(host) {
  const name = host.toLowerCase().replace(/\.$/, "");
  const url = `http://${net.isIPv6(name) ? `[${name}]` : name}`;
  const plain = URL.canParse(url) ? new URL(url).hostname.replace(/^\[|\]$/g, "") : name;
  const mapped = /^::ffff:([0-9a-f]+):([0-9a-f]+)$/.exec(plain);
  if (mapped === null) return plain;
  return mapped.slice(1).flatMap((part) => [Number.parseInt(part, 16) >> 8, Number.parseInt(part, 16) & 255]).join(".");
}

/** Is this address this server? A name is only known by what it is called here. @param {string} host */
export function isLocal(host) {
  const plain = plainHost(host);
  if (LOCAL_NAMES.includes(plain) || plain.endsWith(".localhost") || plain === os.hostname().toLowerCase()) return true;
  if (/^127\.\d+\.\d+\.\d+$/.test(plain) || ["0.0.0.0", "::", "::1"].includes(plain)) return true;
  return Object.values(os.networkInterfaces()).some((addresses) => addresses?.some((own) => plainHost(own.address) === plain));
}

/** @param {Connection["engine"]} engine */
const familyOf = (engine) => (engine === "postgres" ? "postgres" : "mysql");
/** Some servers of MySQL do not tell names in capitals apart. @param {Connection} connection */
const nameOf = ({ engine, database }) => (engine === "postgres" ? database : database.toLowerCase());

/** Everything but the address. @param {Connection} a @param {Connection} b */
const sameButHost = (a, b) => familyOf(a.engine) === familyOf(b.engine) && a.port === b.port && nameOf(a) === nameOf(b);

/** Is it the same database on the same server, whatever that server is called? @param {Connection} a @param {Connection} b */
export const isSameTarget = (a, b) => sameButHost(a, b) && (plainHost(a.host) === plainHost(b.host) || (isLocal(a.host) && isLocal(b.host)));

/** Does `other` name the user of the database `made` here? Its server can have a name that only DNS knows, or a public address; the random user is the same. @param {Connection} made @param {Connection} other */
const isSameUser = (made, other) => sameButHost(made, other) && made.user === other.user && (isLocal(other.host) || MADE_USER_RE.test(made.user));

/** Every database that a record has, had, or is getting. @param {Database} database @returns {Connection[]} */
function connectionsOf({ connection, previous, pending, switching = null }) {
  const { back } = switching ?? {};
  return [connection, ...previous.map((old) => old.connection), ...[pending, switching].filter((other) => other !== null), ...(back === undefined ? [] : [back.connection, ...back.previous.map((old) => old.connection)])];
}

/**
 * @param {Context} ctx
 * @returns {{ records: { space: string, database: Database }[], isComplete: boolean }} of every space
 */
function allRecords(ctx) {
  let isComplete = true;
  const records = readSpaces(ctx.paths).flatMap(({ id: space }) => {
    try {
      return readDatabases(spacePaths(ctx.paths, space)).map((database) => ({ space, database }));
    } catch (error) {
      if (!(error instanceof DeployError)) throw error;
      isComplete = false;
      return [];
    }
  });
  return { records, isComplete };
}

/**
 * Refuse a database that Shiplite has already. Only for who has proved to have a login for it, because the answer says that
 * somebody on this server uses it.
 * @param {Context} ctx
 * @param {Connection} target
 * @param {string} [except] id of the record that is getting it
 * @throws {DeployError}
 */
export async function refuseManaged(ctx, target, except) {
  const known = allRecords(ctx).records.filter(({ database }) => database.id !== except).flatMap(({ database }) => connectionsOf(database));
  if ((await sameTargets(known, target)).length > 0) throw managed();
}

const managed = () => new DeployError("database itu sudah dikelola Shiplite di server ini; pakai database lain");

/** Those of `known` that are the same database on the same server; names are looked up. @param {Connection[]} known @param {Connection} target */
async function sameTargets(known, target) {
  const alike = known.filter((connection) => sameButHost(connection, target));
  if (alike.length === 0) return [];
  const wanted = await serverOf(target.host);
  const same = [];
  for (const connection of alike) if ((await serverOf(connection.host)) === wanted) same.push(connection);
  return same;
}

/** One word for every server; a name of this one is looked up, too. @param {string} host */
async function serverOf(host) {
  const plain = plainHost(host);
  if (isLocal(host)) return "";
  if (net.isIP(plain) !== 0) return plain;
  const addresses = await lookup(plain, { all: true }).catch(() => []);
  return addresses.some(({ address }) => isLocal(address)) ? "" : plain;
}

/**
 * Does this login open its database? One that is right but not for this database counts for nothing: every space has one of
 * its own.
 * A login is a secret of the record it comes from. It may go to the address in that same record, or to the service of
 * Shiplite (atService), and never to an address, or with a certificate or options, that another record brings: a program of
 * that space can listen there.
 * @param {Context} ctx
 * @param {string} space
 * @param {Connection} login
 */
async function opens(ctx, space, login) {
  try {
    const result = await testConnection(ctx, space, login);
    return "steps" in result && result.steps.some(({ step, ok }) => step === "database" && ok);
  } catch (error) {
    if (error instanceof DeployError) return false;
    throw error;
  }
}

/**
 * The same login at the service that Shiplite installed, for a database that was made there: at another address of this
 * server, such as 127.0.0.2, a program of the space that wrote the login down can answer. The port is the same already
 * (sameButHost). Its certificate is for no address that can be checked, but who asks for encryption gets it: an account can
 * be one that is only accepted that way.
 * @param {Connection} login
 * @returns {Connection}
 */
const atService = (login) => ({ ...login, host: SERVICE_HOST, tls: login.tls === "off" ? "off" : "unverified", ca: null, options: "" });

/** @param {string} database */
const inUse = (database) =>
  new DeployError(`database "${database}" masih dipakai lewat koneksi lain yang dikelola Shiplite di server ini, jadi tidak dihapus; lupakan koneksi itu dahulu di halaman Database, atau minta pengelola server memeriksanya`);

/**
 * The records that can keep a database. A space that goes as a whole takes its connected ones along, before its databases.
 * @param {{ space: string, database: Database }[]} records
 * @param {string} [leaving] that space
 */
const withoutLeaving = (records, leaving) => records.filter(({ space, database }) => space !== leaving || database.origin === "created");

/** Records that are not the one of a database made here. @param {{ database: Database }[]} records @param {(connection: Connection) => boolean} isIt */
function strangers(records, isIt) {
  const found = records.filter(({ database }) => connectionsOf(database).some(isIt));
  // The one it was made for has it once; a connected one never made it.
  return found.length > 1 ? found : found.filter(({ database }) => database.origin !== "created");
}

/**
 * Refuse to drop a database that another record logs in to with the same user. In every drop (dropDatabase). Every user of
 * PostgreSQL can read the names of databases and users, so only who has the password too counts; also the one of before,
 * because the list and the server can differ after a change that was cut off.
 * @param {Context} ctx
 * @param {Connection} connection made here
 * @param {string} [leaving] like in withoutLeaving
 * @throws {DeployError}
 */
export function refuseShared(ctx, connection, leaving) {
  const { records, isComplete } = allRecords(ctx);
  const own = records.filter(({ database }) => database.origin === "created").flatMap(({ database }) => connectionsOf(database));
  const passwords = new Set([connection, ...own.filter((other) => isSameUser(connection, other))].map(({ password }) => password));
  const isSameLogin = (/** @type {Connection} */ other) => isSameUser(connection, other) && passwords.has(other.password);
  if (strangers(withoutLeaving(records, leaving), isSameLogin).length > 0) throw inUse(connection.database);
  if (!isComplete) throw new DeployError(`tidak dapat dipastikan bahwa database "${connection.database}" tidak dipakai lewat koneksi lain, karena ada daftar database di server ini yang tidak dapat dibaca; minta pengelola server memeriksanya`);
}

/**
 * The same for records with another user, such as an administrator of the server. Everyone can write down a connection that
 * does not work, and must not be able to keep others from removing their database with it; so only one that opens this
 * database counts.
 * @param {Context} ctx
 * @param {string} id of the record that is about to go
 * @param {Connection[]} connections made here
 * @param {string} [leaving] like in withoutLeaving
 */
export async function refuseOtherLogins(ctx, id, connections, leaving) {
  for (const { space, database } of withoutLeaving(allRecords(ctx).records, leaving).filter((record) => record.database.id !== id)) {
    for (const other of connectionsOf(database)) {
      const [shared] = connections.filter((connection) => isSameTarget(connection, other));
      if (shared !== undefined && (await opens({ ...ctx, paths: spacePaths(ctx.paths, space) }, space, atService(other)))) throw inUse(shared.database);
    }
  }
}

/**
 * Refuse a new record for a database that Shiplite has already. Who cannot open it is told nothing: that record is stored
 * like any other that does not work, and keeps nobody from removing the database (refuseOtherLogins).
 * @param {Context} ctx in the space that asks
 * @param {Connection} connection
 */
export async function refuseKnown(ctx, connection) {
  const { records } = allRecords(ctx);
  const isKnown = async (/** @type {Database["origin"]} */ origin) =>
    (await sameTargets(records.filter(({ database }) => database.origin === origin).flatMap(({ database }) => connectionsOf(database)), connection)).length > 0;
  const space = connectionSpace(ctx.paths);
  if ((await isKnown("created")) && (await opens(ctx, space, atService(connection)))) throw managed();
  // The address of a connected one is what somebody else typed.
  if ((await isKnown("connected")) && (await opens(ctx, space, connection))) throw managed();
}
