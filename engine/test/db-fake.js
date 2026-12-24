// @ts-check
// A PostgreSQL that knows its databases, users and passwords, and apps that only answer while they can log in with the
// variables they were started with. All of it is one plain object, so a test can keep a copy of it.
import fs from "node:fs";
import { envValue } from "../lib/envfile.js";
import { appPaths } from "../lib/registry.js";

/** @typedef {import("../lib/system.js").RunResult} RunResult */
/**
 * @typedef {object} World
 * @property {Record<string, { owner: string, tables: number, routines?: number }>} databases
 * @property {Record<string, { password: string, limit: number }>} users
 * @property {Record<string, string>} running app → the .env it was started with
 * @property {Record<string, string[]>} sick app → databases with which it does not run
 * @property {Record<string, string>} loyal app → the only password with which it runs
 */

/** @returns {World} */
export const emptyWorld = () => ({ databases: {}, users: {}, running: {}, sick: {}, loyal: {} });

/** The database an app was started with; undefined = none. @param {World} world @param {string} app */
export const databaseOf = ({ running }, app) => envValue(running[app] ?? "", "DB_DATABASE");

/** @param {World} world @param {string} app */
export function isHealthy(world, app) {
  const text = world.running[app];
  if (text === undefined) return false;
  const [database, user, password] = ["DB_DATABASE", "DB_USERNAME", "DB_PASSWORD"].map((name) => envValue(text, name) ?? "");
  if (!database) return true;
  return world.databases[database]?.owner === user && world.users[user ?? ""]?.password === password && !world.sick[app]?.includes(database) && (world.loyal[app] ?? password) === password;
}

/**
 * @param {import("../lib/system.js").PlatformPaths} paths
 * @param {() => World} current
 * @param {{ before?: (what: string) => RunResult | undefined | void }} [options] before: called with every statement and
 *   every restart, before it does something
 */
export function fakeServer(paths, current, { before = () => undefined } = {}) {
  const ok = (stdout = "") => ({ status: 0, stdout, stderr: "" });
  /** @type {string[]} */
  const sqls = [];
  /** @param {string} cmd @param {string[]} args @param {string} sql @returns {RunResult | undefined} */
  const run = (cmd, args, sql) => {
    const world = current();
    if (cmd === "dpkg-query") return args.at(-1)?.startsWith("postgresql") ? ok("postgresql-16 installed 16.14-0ubuntu1\n") : undefined;
    if (cmd === "ss") return ok();
    if (cmd === "pg_lsclusters") return ok("16 main 5432 online postgres x x\n");
    const app = cmd === "systemctl" && args[0] === "restart" ? /^app@(.+)\.service$/.exec(args[1] ?? "")?.[1] : undefined;
    if (app !== undefined) {
      const forced = before(`restart ${app}`);
      if (forced) return forced;
      world.running[app] = fs.readFileSync(appPaths(paths, app).env, "utf8");
      return ok();
    }
    if (cmd !== "runuser" || !args.includes("psql")) return undefined;
    sqls.push(sql);
    const forced = before(sql);
    if (forced) return forced;
    const { databases, users } = world;
    const part = (/** @type {RegExp} */ pattern) => pattern.exec(sql)?.slice(1);
    if (sql.includes("SELECT datname FROM pg_database")) return ok(["postgres", ...Object.keys(databases)].join("\n"));
    if (sql.includes("FROM pg_class")) {
      const found = databases[args.at(-1) ?? ""];
      return found ? ok(`${found.owner}\n${found.tables === 0 && !found.routines ? "t" : "f"}\n`) : { status: 2, stdout: "", stderr: "FATAL: database does not exist" };
    }
    const [owned] = part(/pg_get_userbyid.*datname = '([^']+)'/) ?? [];
    if (owned) return ok(databases[owned] ? `${databases[owned].owner}|t|-1\n` : "");
    const [asked] = part(/SELECT 1 FROM pg_roles WHERE rolname = '([^']+)'/) ?? [];
    if (asked) return ok(users[asked] ? "1\n" : "");
    const [made, password = "", limit] = part(/CREATE ROLE "([^"]+)" LOGIN PASSWORD '([^']+)' CONNECTION LIMIT (\d+)/) ?? [];
    if (made) users[made] = { password, limit: Number(limit) };
    const [created, owner = ""] = part(/CREATE DATABASE "([^"]+)" OWNER "([^"]+)"/) ?? [];
    if (created) databases[created] = { owner, tables: 0 };
    const [changed = "", now = ""] = part(/ALTER ROLE "([^"]+)" PASSWORD '([^']+)'/) ?? [];
    if (users[changed]) users[changed].password = now;
    const [limited = "", most] = part(/ALTER ROLE "([^"]+)" CONNECTION LIMIT (\d+)/) ?? [];
    if (users[limited]) users[limited].limit = Number(most);
    const [dropped] = part(/DROP DATABASE IF EXISTS "([^"]+)"/) ?? [];
    if (dropped) delete databases[dropped];
    const [gone] = part(/DROP ROLE IF EXISTS "([^"]+)"/) ?? [];
    if (gone) delete users[gone];
    return ok();
  };
  return { run, sqls };
}

/** The client programs of both servers, as far as clientTools looks for them. @param {string} root */
export function installClients(root) {
  const files = [...["psql", "pg_dump", "pg_restore"].map((name) => `usr/lib/postgresql/16/bin/${name}`), "usr/bin/mariadb", "usr/bin/mariadb-dump"];
  for (const file of files) {
    fs.mkdirSync(`${root}/${file}`.replace(/\/[^/]+$/, ""), { recursive: true });
    fs.writeFileSync(`${root}/${file}`, "");
  }
}

/** The answers to a login that is right, for a database that is not for this user. */
export const CLOSED_TO_USER = {
  postgres: 'psql: error: connection to server at "127.0.0.1", port 5432 failed: FATAL:  permission denied for database "toko"\nDETAIL:  User does not have CONNECT privilege.',
  mariadb: "ERROR 1044 (42000): Access denied for user 'u_x'@'localhost' to database 'toko'",
};

/** What the unit of a connection test writes (lib/db-probe.js). @param {boolean} works @param {string} [stderr] of one that does not */
export function loginReport(works, stderr = 'password authentication failed for user "x"') {
  const client = works
    ? { part: "client", ms: 5, error: null, lines: ["u_x", "16.14", "t"], marks: [1, 2, 3], stderr: "" }
    : { part: "client", ms: 5, error: "EXIT", lines: [], marks: [], stderr };
  const reports = [{ part: "address", ms: 1, error: null }, { part: "port", ms: 1, error: null }, client];
  return { status: 0, stdout: reports.map((report) => JSON.stringify(report)).join("\n"), stderr: "Finished with result: success\nMain processes terminated with: code=exited/status=0\n" };
}
