// @ts-check
// Creates a database for the app "kedai" and kills itself at one moment of that, without any chance to clean up:
//   node db-killed.js <root> <space> <moment> <file for the databases that are on the server by then>
import fs from "node:fs";
import { createFor } from "../../lib/db-admin.js";
import { inSpace } from "../../lib/spaces.js";
import { platformPaths } from "../../lib/system.js";
import { fakeSystem } from "../helpers.js";

const [root = "", space = "", moment = "", file = ""] = process.argv.slice(2);
// `node --test` without arguments runs every file below test/, this one too.
if (root === "") process.exit();
/** @type {[string, string][]} */
const databases = [];
const die = () => {
  fs.writeFileSync(file, JSON.stringify(databases));
  process.kill(process.pid, "SIGKILL");
};

const rename = fs.renameSync;
fs.renameSync = (from, to) => {
  rename(from, to);
  const name = String(to);
  if (moment === ".env written" && name.endsWith("/kedai/shared/.env")) die();
  if (moment === "list written" && name.endsWith("/databases.json") && JSON.parse(fs.readFileSync(name, "utf8")).databases[0].links.length > 0) die();
};

const { sys } = fakeSystem();
const { run } = sys;
sys.run = (cmd, args, opts) => {
  const ok = (stdout = "") => ({ status: 0, stdout, stderr: "" });
  if (cmd === "dpkg-query") return ok("postgresql-16 installed 16.14-0ubuntu1\n");
  if (cmd === "pg_lsclusters") return ok("16 main 5432 online postgres x x\n");
  if (cmd === "systemctl" && args[0] === "restart" && moment === "restart") die();
  const sql = opts?.input ?? "";
  if (cmd !== "runuser" || sql === "") return run(cmd, args, opts);
  if (sql.includes(moment)) die();
  const created = /CREATE DATABASE "([^"]+)" OWNER "([^"]+)"/.exec(sql);
  if (created) databases.push([created[1] ?? "", created[2] ?? ""]);
  if (sql.includes("ALLOW_CONNECTIONS true") && moment === "made") die();
  if (sql.includes("SELECT count(*) FROM pg_database")) return ok("0\n");
  return ok();
};

/** @type {import("../../lib/databases.js").Variable[]} */
const variables = [
  { name: "DB_CONNECTION", part: "connection" },
  { name: "DB_HOST", part: "host" },
  { name: "DB_PORT", part: "port" },
  { name: "DB_DATABASE", part: "database" },
  { name: "DB_USERNAME", part: "user" },
  { name: "DB_PASSWORD", part: "password" },
];
const ctx = { ...inSpace({ paths: platformPaths(root), sys }, space), stableMs: 0, workerStableMs: 0 };
await createFor(ctx, { engine: "postgres", name: "toko", app: "kedai", variables });
