// @ts-check
import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, describe, it, mock } from "node:test";
import {
  cleanTools,
  clientTools,
  installEstimate,
  installService,
  installTools,
  newerTools,
  removeService,
  serviceDetails,
  services,
  toolProblem,
} from "../lib/db-service.js";
import { handleRequest } from "../lib/agent.js";
import { createDatabase } from "../lib/db-sql.js";
import { jobScope, readJob, runJob, startJob } from "../lib/jobs.js";
import { lockHolder } from "../lib/lock.js";
import { createSpace } from "../lib/spaces.js";
import { createTestEnv, fakeSystem, holdLock } from "./helpers.js";

const APT_GET =
  "env LC_ALL=C DEBIAN_FRONTEND=noninteractive NEEDRESTART_SUSPEND=1 apt-get -y -q -o DPkg::Lock::Timeout=600 " +
  "-o Dpkg::Options::=--force-confdef -o Dpkg::Options::=--force-confold";

/** @type {ReturnType<typeof createTestEnv>} */
let env;
beforeEach(() => {
  env = createTestEnv();
  meminfo(1961, 1200);
});
afterEach(() => env.cleanup());

/** @param {number} totalMb @param {number} availableMb */
function meminfo(totalMb, availableMb) {
  fs.mkdirSync(path.join(env.root, "proc"), { recursive: true });
  fs.writeFileSync(path.join(env.root, "proc", "meminfo"), `MemTotal: ${totalMb * 1024} kB\nMemAvailable: ${availableMb * 1024} kB\n`);
}

const pgFile = () => path.join(env.root, "etc", "postgresql", "16", "main", "conf.d", "shiplite.conf");
const dropIn = () => path.join(env.paths.systemdDir, "postgresql@16-main.service.d", "10-shiplite.conf");
const mariaFile = () => path.join(env.root, "etc", "mysql", "mariadb.conf.d", "90-shiplite.cnf");
const dataDir = () => path.join(env.root, "var", "lib", "mysql");
const ok = (/** @type {string} */ stdout = "") => ({ status: 0, stdout, stderr: "" });
const failure = (/** @type {string} */ stderr, status = 100) => ({ status, stdout: "", stderr });

/**
 * A server with apt, dpkg, ss, systemd, and both database services, in memory.
 * @param {{ installed?: Record<string, string>, ports?: Record<number, string> }} [options] installed: package → version;
 *   ports: port → program of the owner that listens there
 */
function server({ installed = {}, ports = {} } = {}) {
  const box = {
    /** @type {Map<string, { status: string, version: string }>} */
    packages: new Map(Object.entries(installed).map(([name, version]) => [name, { status: "installed", version }])),
    /** Port → program that listens. */
    ports: new Map(Object.entries(ports).map(([port, program]) => [Number(port), program])),
    address: "127.0.0.1",
    running: new Set(),
    /** Databases besides the ones of the service. */
    databases: { postgres: 0, mariadb: 0 },
    /** Packages that apt would take away as well. @type {string[]} */
    dependants: [],
    /** To let a command fail. @type {(cmd: string, args: string[]) => import("../lib/system.js").RunResult | undefined} */
    fail: () => undefined,
    /** What each command saw of the settings files. @type {{ call: string, files: string[] }[]} */
    seen: [],
    /** SQL given to the services. @type {string[]} */
    sql: [],
    /** Clusters of version 16 besides "main". @type {string[]} */
    clusters: [],
  };
  const start = (/** @type {"postgres" | "mariadb"} */ engine) => {
    box.running.add(engine);
    box.ports.set(engine === "postgres" ? 5432 : 3306, engine === "postgres" ? "postgres" : "mariadbd");
  };
  const stop = (/** @type {"postgres" | "mariadb"} */ engine) => {
    box.running.delete(engine);
    box.ports.delete(engine === "postgres" ? 5432 : 3306);
  };
  if (box.packages.has("postgresql-16")) start("postgres");
  if (box.packages.has("mariadb-server") || box.packages.has("mysql-server-8.0")) start("mariadb");

  /** @type {import("./helpers.js").FakeOptions["runHook"]} */
  const runHook = (cmd, args) => {
    box.seen.push({ call: [cmd, ...args].join(" "), files: [pgFile(), mariaFile()].filter((file) => fs.existsSync(file)) });
    const failed = box.fail(cmd, args);
    if (failed !== undefined) return failed;
    if (cmd === "dpkg-query") {
      const pattern = new RegExp(`^${(args.at(-1) ?? "").replaceAll("*", ".*")}$`);
      const lines = [...box.packages].filter(([name]) => pattern.test(name)).map(([name, p]) => `${name} ${p.status} ${p.version}\n`);
      return lines.length > 0 ? ok(lines.join("")) : failure("dpkg-query: no packages found", 1);
    }
    if (cmd === "ss") {
      const port = Number(/:(\d+)$/.exec(args.at(-1) ?? "")?.[1]);
      const program = box.ports.get(port);
      return ok(program === undefined ? "" : `LISTEN 0 200 ${box.address}:${port} 0.0.0.0:* users:(("${program}",pid=7,fd=5))\n`);
    }
    if (cmd === "pg_lsclusters") {
      const line = (/** @type {string} */ name, /** @type {number} */ port, /** @type {string} */ state) => `16 ${name} ${port} ${state} postgres /var/lib/postgresql/16/${name} /var/log/x\n`;
      const main = box.packages.has("postgresql-16") ? line("main", 5432, box.running.has("postgres") ? "online" : "down") : "";
      return ok(main + box.clusters.map((name, i) => line(name, 5433 + i, "down")).join(""));
    }
    if (cmd === "runuser") {
      box.sql.push("postgres");
      return ok(`${box.databases.postgres}\n`);
    }
    if (cmd === "mariadb" || cmd === "mysql") {
      box.sql.push(cmd);
      return ok(`3306\t${box.databases.mariadb}\n`);
    }
    if (cmd === "systemctl") {
      const [action = "", unit = ""] = args;
      const engine = unit.startsWith("postgres") ? "postgres" : "mariadb";
      if (action === "is-active") return box.running.has(engine) ? ok("active\n") : failure("", 3);
      if (action === "show") return ok(`${50 * 1024 * 1024}\n`);
      if (action === "restart") start(engine);
      if (action === "stop") stop(engine);
      return ok();
    }
    if (cmd === "env" || cmd === "apt-get") {
      const sub = args.find((arg) => ["update", "install", "remove"].includes(arg)) ?? "";
      const names = args.slice(args.indexOf(sub) + 1).filter((arg) => !arg.startsWith("-"));
      if (args.includes("-s")) return ok([...names, ...box.dependants].map((name) => `Remv ${name} [1]\n`).join(""));
      if (sub === "install") {
        if (names.includes("mariadb-server")) {
          fs.mkdirSync(dataDir(), { recursive: true });
          fs.chmodSync(dataDir(), 0o755);
        }
        for (const name of names) {
          if (name === "postgresql") box.packages.set("postgresql-16", { status: "installed", version: "16.10-0ubuntu1" });
          box.packages.set(name, { status: "installed", version: name.startsWith("mariadb") ? "1:10.11.13-0ubuntu1" : "16+257build1.1" });
        }
      }
      if (sub === "remove") {
        for (const name of names) box.packages.delete(name);
        if (names.includes("postgresql-16")) stop("postgres");
        if (names.includes("mariadb-server")) stop("mariadb");
      }
      return ok();
    }
    return undefined;
  };
  const fake = fakeSystem({ runHook });
  return { box, fake, ctx: { paths: env.paths, sys: fake.sys } };
}

/** What apt did, and what changed services. @param {string[]} calls */
const changes = (calls) => calls.filter((call) => /^env |^systemctl (enable|disable|restart|stop|mask)/.test(call));

/** @param {ReturnType<typeof server>} scene @param {string} engine */
const find = (scene, engine) => services(scene.ctx).find((service) => service.engine === engine);

describe("services", () => {
  it("both absent on a server without a database", () => {
    const scene = server();
    const empty = { state: "absent", version: null, port: null, running: false, problem: null, memoryMb: null, databases: 0 };
    assert.deepEqual(services(scene.ctx), [
      { engine: "postgres", product: "postgres", ...empty },
      { engine: "mariadb", product: "mariadb", ...empty },
    ]);
  });

  it("a service of the owner is existing, with its version, port, memory, and databases", () => {
    const scene = server({ installed: { "postgresql-16": "16.10-0ubuntu1" } });
    scene.box.databases.postgres = 3;
    assert.deepEqual(find(scene, "postgres"), {
      engine: "postgres", product: "postgres", state: "existing", version: "16.10", port: 5432, running: true, problem: null, memoryMb: 50, databases: 3,
    });
    assert.deepEqual(changes(scene.fake.calls), []);
  });

  it("MySQL is existing as product mysql, asked with its own client", () => {
    const scene = server({ installed: { "mysql-server": "8.0.43-0ubuntu1", "mysql-server-8.0": "8.0.43-0ubuntu1" } });
    scene.box.databases.mariadb = 2;
    const mysql = find(scene, "mariadb");
    assert.deepEqual([mysql?.state, mysql?.product, mysql?.version, mysql?.databases], ["existing", "mysql", "8.0.43", 2]);
    assert.ok(!scene.box.sql.includes("mariadb"));
  });

  it("a port that another program uses is blocked, with its name", () => {
    const scene = server({ ports: { 5432: "docker-proxy" } });
    const postgres = find(scene, "postgres");
    assert.equal(postgres?.state, "blocked");
    assert.match(postgres?.problem ?? "", /port 5432 dipakai program lain \(docker-proxy\)/);
    assert.equal(find(scene, "mariadb")?.state, "absent");
  });

  it("a stopped service says so", () => {
    const scene = server({ installed: { "mariadb-server": "1:10.11.13-0ubuntu1" } });
    scene.box.running.clear();
    const maria = find(scene, "mariadb");
    assert.deepEqual([maria?.state, maria?.running, maria?.problem, maria?.version], ["existing", false, "layanan tidak berjalan", "10.11.13"]);
  });

  it("serviceDetails gives an estimate for absent services only", () => {
    const scene = server({ installed: { "postgresql-16": "16.10" } });
    const [postgres, mariadb] = serviceDetails(scene.ctx);
    assert.equal(postgres?.estimate, null);
    assert.deepEqual([postgres, mariadb].map((service) => service?.memoryBytes), [50 * 1024 ** 2, null]);
    assert.deepEqual(mariadb?.estimate, { availableMb: 1200, afterMb: 1103, needsConsent: false });
  });
});

describe("installEstimate", () => {
  it("needs consent when less than 200 MB would be left", () => {
    const { ctx } = server();
    meminfo(961, 271);
    assert.deepEqual(installEstimate(ctx, "postgres"), { availableMb: 271, afterMb: 199, needsConsent: true });
    meminfo(961, 272);
    assert.equal(installEstimate(ctx, "postgres").needsConsent, false);
    meminfo(961, 296);
    assert.equal(installEstimate(ctx, "mariadb").needsConsent, true);
    meminfo(961, 297);
    assert.equal(installEstimate(ctx, "mariadb").needsConsent, false);
  });
});

describe("installService", () => {
  it("writes the settings before apt, restarts after, and closes the built-in databases of PostgreSQL", async () => {
    const scene = server();
    await installService(scene.ctx, "postgres", { consent: false });
    assert.deepEqual(changes(scene.fake.calls), [
      `${APT_GET} update`,
      `${APT_GET} install --no-install-recommends --no-remove postgresql`,
      "systemctl enable postgresql.service",
      "systemctl restart postgresql@16-main.service",
    ]);
    assert.ok(scene.box.seen.filter(({ call }) => call.startsWith("env ")).every(({ files }) => files.includes(pgFile())));
    assert.equal(
      fs.readFileSync(pgFile(), "utf8").replace(/^#.*\n/gm, ""),
      "listen_addresses = 'localhost'\nshared_buffers = 61MB\nmax_connections = 40\nmax_parallel_workers_per_gather = 0\n" +
        "max_worker_processes = 2\nautovacuum_max_workers = 1\nwork_mem = 2MB\nmaintenance_work_mem = 32MB\njit = off\n",
    );
    assert.equal(fs.statSync(pgFile()).mode & 0o777, 0o644);
    assert.ok(scene.fake.calls.some((call) => call.startsWith("runuser -u postgres -- psql")));
    assert.equal(find(scene, "postgres")?.state, "ours");
  });

  it("PostgreSQL gets a drop-in with which it survives an OOM kill, before it starts; it goes away with the service", async () => {
    const scene = server();
    await installService(scene.ctx, "postgres", { consent: false });
    assert.equal(fs.readFileSync(dropIn(), "utf8"), fs.readFileSync(new URL("../templates/postgresql-shiplite.conf", import.meta.url), "utf8"));
    assert.equal(fs.statSync(dropIn()).mode & 0o777, 0o644);
    // A limit of starts would also count the restarts of the owner, and leave the databases of all spaces down.
    assert.doesNotMatch(fs.readFileSync(dropIn(), "utf8"), /^StartLimit/m);
    const { calls } = scene.fake;
    assert.deepEqual(calls.filter((call) => /^systemctl (daemon-reload|restart)/.test(call)), ["systemctl daemon-reload", "systemctl restart postgresql@16-main.service"]);
    calls.length = 0;
    // The settings file says whose service it is, so it goes last.
    let last = false;
    const rmSync = fs.rmSync;
    mock.method(fs, "rmSync", (/** @type {string} */ file, /** @type {fs.RmOptions} */ options) => {
      if (file === pgFile()) last = !fs.existsSync(dropIn());
      rmSync(file, options);
    });
    await removeService(scene.ctx, "postgres").finally(() => mock.restoreAll());
    assert.ok(last);
    assert.equal(fs.existsSync(path.dirname(dropIn())), false);
    assert.ok(calls.includes("systemctl daemon-reload"));
  });

  it("the drop-in stays when the owner has put another file beside it, and a service of the owner gets none", async () => {
    const scene = server();
    await installService(scene.ctx, "postgres", { consent: false });
    const own = path.join(path.dirname(dropIn()), "own.conf");
    fs.writeFileSync(own, "");
    await removeService(scene.ctx, "postgres");
    assert.deepEqual([fs.existsSync(dropIn()), fs.existsSync(own)], [false, true]);
    fs.rmSync(path.dirname(own), { recursive: true });
    const theirs = server({ installed: { "postgresql-16": "16.10" } });
    await assert.rejects(installService(theirs.ctx, "postgres", { consent: true }), /bukan oleh Shiplite/);
    assert.equal(fs.existsSync(dropIn()), false);
    // MariaDB comes with a unit that starts it again.
    await installService(server().ctx, "mariadb", { consent: false });
    assert.equal(fs.existsSync(path.join(env.paths.systemdDir, "mariadb.service.d")), false);
  });

  it("MariaDB, with the buffer bound to 32 and 256 MB", async () => {
    for (const [total, buffer] of /** @type {[number, number][]} */ ([[512, 32], [1961, 61], [32_000, 256]])) {
      meminfo(total, 1200);
      const scene = server();
      await installService(scene.ctx, "mariadb", { consent: false });
      assert.equal(
        fs.readFileSync(mariaFile(), "utf8").replace(/^#.*\n/gm, ""),
        `[mariadbd]\nbind-address=127.0.0.1\ninnodb_buffer_pool_size=${buffer}M\ninnodb_log_buffer_size=4M\nkey_buffer_size=1M\n` +
          "aria_pagecache_buffer_size=4M\nmax_connections=40\ntable_open_cache=200\nquery_cache_size=0\n",
      );
      assert.ok(scene.fake.calls.includes(`${APT_GET} install --no-install-recommends --no-remove mariadb-server`));
      assert.equal(find(scene, "mariadb")?.state, "ours");
      fs.rmSync(mariaFile());
    }
  });

  it("is refused without consent when RAM is short, before anything changes", async () => {
    meminfo(961, 150);
    const scene = server();
    await assert.rejects(installService(scene.ctx, "mariadb", { consent: false }), /RAM server tinggal 150 MB.*Setujui/);
    assert.deepEqual(changes(scene.fake.calls), []);
    assert.equal(fs.existsSync(mariaFile()), false);
    await installService(scene.ctx, "mariadb", { consent: true });
    assert.equal(find(scene, "mariadb")?.state, "ours");
  });

  it("refuses MariaDB beside MySQL before apt runs", async () => {
    const scene = server({ installed: { "mysql-server-8.0": "8.0.43" } });
    await assert.rejects(installService(scene.ctx, "mariadb", { consent: true }), /MySQL sudah terpasang/);
    assert.deepEqual(changes(scene.fake.calls), []);
    assert.equal(fs.existsSync(mariaFile()), false);
  });

  it("refuses a service of the owner, and a port in use, without touching them", async () => {
    const existing = server({ installed: { "postgresql-16": "16.10" } });
    await assert.rejects(installService(existing.ctx, "postgres", { consent: true }), /bukan oleh Shiplite/);
    const blocked = server({ ports: { 3306: "docker-proxy" } });
    await assert.rejects(installService(blocked.ctx, "mariadb", { consent: true }), /docker-proxy/);
    assert.deepEqual([changes(existing.fake.calls), changes(blocked.fake.calls)], [[], []]);
    assert.deepEqual([fs.existsSync(pgFile()), fs.existsSync(mariaFile())], [false, false]);
  });

  it("nothing installed: the settings file goes away again and apt's reason is shown", async () => {
    const scene = server();
    scene.box.fail = (cmd, args) => (cmd === "env" && args.includes("install") ? failure("E: Packages need to be removed but remove is disabled.") : undefined);
    await assert.rejects(installService(scene.ctx, "mariadb", { consent: false }), /MariaDB gagal dipasang: E: .*remove is disabled/);
    assert.equal(fs.existsSync(mariaFile()), false);
  });

  it("cut off halfway: not installed, and running it again finishes it", async () => {
    const scene = server();
    scene.box.fail = (cmd, args) => {
      if (cmd !== "env" || !args.includes("install")) return undefined;
      scene.box.packages.set("postgresql-16", { status: "half-configured", version: "16.10" });
      return failure("E: Sub-process /usr/bin/dpkg returned an error code (1)");
    };
    await assert.rejects(installService(scene.ctx, "postgres", { consent: false }), /gagal dipasang/);
    const half = find(scene, "postgres");
    assert.deepEqual([half?.state, half?.problem], ["absent", "pemasangan sebelumnya belum selesai; pasang lagi"]);
    scene.box.fail = () => undefined;
    await installService(scene.ctx, "postgres", { consent: false });
    assert.equal(find(scene, "postgres")?.state, "ours");
  });

  it("a failure after the package (the REVOKE) does not count as installed", async () => {
    const scene = server();
    scene.box.fail = (cmd) => (cmd === "runuser" ? failure("psql: error", 2) : undefined);
    await assert.rejects(installService(scene.ctx, "postgres", { consent: false }), /hak masuk ke database bawaan/);
    scene.box.fail = () => undefined;
    assert.equal(find(scene, "postgres")?.state, "absent");
    await installService(scene.ctx, "postgres", { consent: false });
    assert.equal(find(scene, "postgres")?.state, "ours");
  });

  it("stops a service that listens on an address that others can reach", async () => {
    for (const address of ["0.0.0.0", "*", "[::]", "192.0.2.10"]) {
      const scene = server();
      scene.box.address = address;
      await assert.rejects(installService(scene.ctx, "mariadb", { consent: false }), /terbuka di alamat/);
      assert.ok(scene.fake.calls.includes("systemctl stop mariadb.service"), address);
      // Nor may it come back at the next boot.
      assert.ok(scene.fake.calls.includes("systemctl disable mariadb.service"), address);
      assert.ok(!fs.existsSync(mariaFile()) || !fs.readFileSync(mariaFile(), "utf8").includes("installation complete"), address);
      fs.rmSync(mariaFile(), { force: true });
    }
  });

  it("disables a stopped service at boot, and a later installation enables it again", async () => {
    for (const [engine, boot] of /** @type {const} */ ([["postgres", "postgresql.service"], ["mariadb", "mariadb.service"]])) {
      const scene = server();
      scene.box.address = "0.0.0.0";
      await assert.rejects(installService(scene.ctx, engine, { consent: false }), /terbuka di alamat/);
      assert.equal(changes(scene.fake.calls).at(-1), `systemctl disable ${boot}`);
      scene.box.address = "127.0.0.1";
      scene.fake.calls.length = 0;
      await installService(scene.ctx, engine, { consent: false });
      assert.ok(scene.fake.calls.includes(`systemctl enable ${boot}`));
    }
  });

  it("disables MariaDB too when it does not answer", async () => {
    const scene = server();
    scene.box.fail = (cmd) => (cmd === "mariadb" ? failure("ERROR 2002", 1) : undefined);
    await assert.rejects(installService(scene.ctx, "mariadb", { consent: false }), /tidak menjawab/);
    assert.ok(scene.fake.calls.includes("systemctl disable mariadb.service"));
  });

  it("closes the data folder of the MariaDB it installs: the folders in it are named after the databases", async () => {
    const scene = server();
    await installService(scene.ctx, "mariadb", { consent: false });
    assert.equal(fs.statSync(dataDir()).mode & 0o777, 0o750);
  });

  it("leaves the data folder of a MariaDB or MySQL that was there before", async () => {
    for (const name of ["mariadb-server", "mysql-server-8.0"]) {
      const scene = server({ installed: { [name]: "1" } });
      fs.mkdirSync(dataDir(), { recursive: true });
      fs.chmodSync(dataDir(), 0o755);
      await assert.rejects(installService(scene.ctx, "mariadb", { consent: true }));
      services(scene.ctx);
      assert.equal(fs.statSync(dataDir()).mode & 0o777, 0o755, name);
    }
  });

  it("does nothing on a service that is installed and running", async () => {
    const scene = server();
    await installService(scene.ctx, "mariadb", { consent: false });
    const before = changes(scene.fake.calls).length;
    await installService(scene.ctx, "mariadb", { consent: false });
    assert.equal(changes(scene.fake.calls).length, before);
  });
});

describe("removeService", () => {
  /** @param {"postgres" | "mariadb"} engine */
  async function installed(engine) {
    const scene = server();
    await installService(scene.ctx, engine, { consent: false });
    scene.fake.calls.length = 0;
    return scene;
  }

  it("removes the packages of the service without purge, and its own settings file", async () => {
    for (const [engine, names, file] of /** @type {const} */ ([["postgres", "postgresql-16 postgresql", pgFile], ["mariadb", "mariadb-server", mariaFile]])) {
      const scene = await installed(engine);
      await removeService(scene.ctx, engine);
      const [removal, ...rest] = changes(scene.fake.calls);
      assert.deepEqual(rest, []);
      assert.ok(removal?.startsWith(`${APT_GET} remove --no-auto-remove `), removal);
      assert.deepEqual(removal?.split(" remove --no-auto-remove ")[1]?.split(" ").sort(), names.split(" ").sort());
      assert.ok(!scene.fake.calls.some((call) => call.includes("purge")));
      assert.equal(fs.existsSync(file()), false);
      assert.equal(find(scene, engine)?.state, "absent");
    }
  });

  it("is refused while there is a database, also one that Shiplite has no record of", async () => {
    for (const engine of /** @type {const} */ (["postgres", "mariadb"])) {
      const scene = await installed(engine);
      scene.box.databases[engine] = 1;
      await assert.rejects(removeService(scene.ctx, engine), /masih berisi 1 database/);
      assert.deepEqual(changes(scene.fake.calls), []);
    }
  });

  it("is refused when the service cannot be asked", async () => {
    const scene = await installed("postgres");
    scene.box.fail = (cmd) => (cmd === "runuser" ? failure("no", 2) : undefined);
    await assert.rejects(removeService(scene.ctx, "postgres"), /tidak dapat diperiksa/);
    assert.deepEqual(changes(scene.fake.calls), []);
  });

  it("is refused for a service that Shiplite did not install, and for none at all", async () => {
    const existing = server({ installed: { "mariadb-server": "1:10.11.13" } });
    await assert.rejects(removeService(existing.ctx, "mariadb"), /tidak dipasang Shiplite/);
    await assert.rejects(removeService(existing.ctx, "postgres"), /tidak terpasang/);
    assert.deepEqual(changes(existing.fake.calls), []);
  });

  it("is refused while the package serves a cluster of the owner too, which is named", async () => {
    const scene = await installed("postgres");
    scene.box.clusters = ["milik"];
    await assert.rejects(removeService(scene.ctx, "postgres"), /klaster.*16\/milik/);
    assert.deepEqual(changes(scene.fake.calls), []);
    assert.equal(fs.existsSync(pgFile()), true);
  });

  it("is refused when the clusters cannot be listed", async () => {
    const scene = await installed("postgres");
    let asked = 0;
    // The first question finds the service; the second is about the other clusters.
    scene.box.fail = (cmd) => (cmd === "pg_lsclusters" && ++asked > 1 ? failure("no", 1) : undefined);
    await assert.rejects(removeService(scene.ctx, "postgres"), /klaster PostgreSQL tidak dapat diperiksa/);
    assert.deepEqual(changes(scene.fake.calls), []);
  });

  it("holds the lock of the server while apt waits, so a creation that arrives then is refused and told why", async () => {
    const scene = await installed("postgres");
    let waited = false;
    scene.box.fail = (cmd, args) => (cmd === "env" && args.includes("remove") && !waited ? failure("E: Could not get lock /var/lib/dpkg/lock-frontend") : undefined);
    /** @type {string[]} */
    const seen = [];
    const creating = { paths: env.paths, sys: { ...scene.fake.sys, sleep: async () => {} } };
    scene.ctx.sys.sleep = async () => {
      waited = true;
      seen.push(String(lockHolder(env.paths.databaseServerLock)));
      await assert.rejects(createDatabase(creating, "postgres", "toko", 15), /layanan database sedang dilepas/);
      seen.push("refused");
    };
    await removeService(scene.ctx, "postgres");
    assert.deepEqual(seen, ["remove", "refused"]);
    assert.equal(lockHolder(env.paths.databaseServerLock), null);
    assert.equal(find(scene, "postgres")?.state, "absent");
  });

  it("waits for a creation that runs, and counts its database", async () => {
    const scene = await installed("mariadb");
    fs.mkdirSync(path.dirname(env.paths.databaseServerLock), { recursive: true });
    const release = holdLock(env.paths.databaseServerLock, "database");
    scene.ctx.sys.sleep = async () => {
      scene.box.databases.mariadb = 1;
      release();
    };
    await assert.rejects(removeService(scene.ctx, "mariadb"), /masih berisi 1 database/);
    assert.deepEqual(changes(scene.fake.calls), []);
  });

  it("is refused when another package would go along", async () => {
    const scene = await installed("postgres");
    scene.box.dependants = ["postgresql-16-postgis-3"];
    await assert.rejects(removeService(scene.ctx, "postgres"), /masih diperlukan paket lain \(postgresql-16-postgis-3\)/);
    assert.deepEqual(changes(scene.fake.calls), []);
    assert.equal(fs.existsSync(pgFile()), true);
  });
});

describe("client tools", () => {
  /** @param {string} dir @param {string[]} programs */
  const have = (dir, programs) => {
    fs.mkdirSync(path.join(env.root, dir), { recursive: true });
    for (const program of programs) fs.writeFileSync(path.join(env.root, dir, program), "");
  };

  it("PostgreSQL: the programs of 16 up to 16, and of 17 and 18 their own; the missing package otherwise", () => {
    const { ctx } = server();
    assert.deepEqual(clientTools(ctx, "postgres", null), { missing: "postgresql-client-16" });
    const programs = ["psql", "pg_dump", "pg_restore"];
    have("usr/lib/postgresql/16/bin", programs);
    for (const major of [null, 14, 16]) assert.deepEqual(clientTools(ctx, "postgres", major), { dir: "/usr/lib/postgresql/16/bin" });
    // Those of 18 cannot stand in for 17: what they write need not fit into a 17 again.
    have("usr/lib/postgresql/18/bin", programs);
    assert.deepEqual(clientTools(ctx, "postgres", 18), { dir: "/usr/lib/postgresql/18/bin" });
    assert.deepEqual(clientTools(ctx, "postgres", 17), { missing: "postgresql-client-17" });
    assert.deepEqual(newerTools(ctx.paths), { 17: false, 18: true });
  });

  it("a PostgreSQL that is newer than 18 is refused with its version", () => {
    for (const major of [19, 20]) assert.throws(() => clientTools(server().ctx, "postgres", major), new RegExp(`^DeployError: PostgreSQL ${major} belum didukung.*versi 18`));
  });

  it("says who can install what is missing", () => {
    assert.equal(toolProblem("postgresql-client-18"), "Alat PostgreSQL 18 belum terpasang. Pengelola server dapat memasangnya di halaman Database atau dengan: sudo shiplite db tools 18");
    assert.match(toolProblem("mariadb-client"), /belum terpasang \(mariadb-client\)/);
  });

  it("MySQL and MariaDB use the programs of MariaDB, or those of MySQL that are there already", () => {
    const { ctx } = server();
    const both = /** @type {const} */ (["mariadb", "mysql"]);
    have("usr/bin", ["mysql", "mariadb"]);
    for (const engine of both) assert.deepEqual(clientTools(ctx, engine, 8), { missing: "mariadb-client" });
    // With Ubuntu's mysql-server, mariadb-client cannot be installed without removing it.
    have("usr/bin", ["mysqldump"]);
    for (const engine of both) assert.deepEqual(clientTools(ctx, engine, null), { dir: "/usr/bin", client: "mysql" });
    have("usr/bin", ["mariadb-dump"]);
    for (const engine of both) assert.deepEqual(clientTools(ctx, engine, null), { dir: "/usr/bin", client: "mariadb" });
  });

  it("installTools installs exactly the known packages of Ubuntu, with the guards", async () => {
    for (const tool of ["postgresql-client-16", "mariadb-client"]) {
      const scene = server();
      await installTools(scene.ctx, tool);
      assert.deepEqual(changes(scene.fake.calls), [`${APT_GET} update`, `${APT_GET} install --no-install-recommends --no-remove ${tool}`]);
    }
    const scene = server();
    for (const tool of ["postgresql-client-19", "postgresql-18", "mariadb-server", "-o", "", "constructor"]) {
      await assert.rejects(installTools(scene.ctx, tool), /alat tidak dikenal/);
    }
    assert.deepEqual(scene.fake.calls, []);
  });

  it("apt problems are readable", async () => {
    const scene = server();
    scene.box.fail = (cmd, args) => (cmd === "env" && args.includes("install") ? failure("The following packages will be REMOVED:\n  mysql-client\nE: Packages need to be removed but remove is disabled.") : undefined);
    await assert.rejects(installTools(scene.ctx, "mariadb-client"), /mariadb-client gagal dipasang: E: .*paket yang harus dihapus: mysql-client/);
  });

  describe("of PostgreSQL 17 and 18", () => {
    const source = () => path.join(env.paths.aptDir, "sources.list.d", "shiplite-postgresql.sources");
    const pin = () => path.join(env.paths.aptDir, "preferences.d", "shiplite-postgresql");
    const upgrades = () => path.join(env.paths.aptDir, "apt.conf.d", "52shiplite-postgresql");
    const mine = () => [source(), pin(), upgrades(), env.paths.postgresKeyring].map((file) => fs.existsSync(file));
    const ALL = [true, true, true, true];
    const NONE = [false, false, false, false];
    const REFRESH = `${APT_GET} update`;
    const SHORT = APT_GET.replace("Timeout=600", "Timeout=30");
    const REFRESH_SHORT = `${SHORT} update`;
    const UBUNTU_LIBRARY = `${SHORT} install --no-install-recommends --no-remove --allow-downgrades libpq5/noble-updates`;
    /** A server where the tools came, with the library that came along. @param {string[]} [tools] */
    const withTools = async (tools = ["postgresql-client-18"]) => {
      const scene = server();
      for (const tool of tools) await installTools(scene.ctx, tool);
      scene.box.packages.set("libpq5", { status: "installed", version: "19.0-2.pgdg24.04+1" });
      scene.fake.calls.length = 0;
      return scene;
    };
    const UNREACHABLE = "W: Failed to fetch https://apt.postgresql.org/pub/repos/apt/dists/noble-pgdg/InRelease  Could not connect\n";

    it("come from apt.postgresql.org, which may provide only them and their library", async () => {
      for (const tool of ["postgresql-client-17", "postgresql-client-18"]) {
        const scene = server();
        await installTools(scene.ctx, tool);
        // The library by name: apt-get does not update what is there and new enough for the tool.
        assert.deepEqual(changes(scene.fake.calls), [REFRESH, `${APT_GET} install --no-install-recommends --no-remove ${tool} libpq5`]);
        assert.ok(!scene.fake.calls.some((call) => call.startsWith("systemctl")));
      }
      assert.equal(crypto.createHash("sha256").update(fs.readFileSync(env.paths.postgresKeyring)).digest("hex"), "0144068502a1eddd2a0280ede10ef607d1ec592ce819940991203941564e8e76");
      assert.equal(fs.readFileSync(source(), "utf8"), `Types: deb\nURIs: https://apt.postgresql.org/pub/repos/apt/\nSuites: noble-pgdg\nComponents: main\nArchitectures: amd64\nSigned-By: ${env.paths.postgresKeyring}\n`);
      assert.equal(fs.readFileSync(pin(), "utf8"), "Package: *\nPin: origin apt.postgresql.org\nPin-Priority: 1\n\nPackage: postgresql-client-17 postgresql-client-18 libpq5\nPin: origin apt.postgresql.org\nPin-Priority: 600\n");
      assert.equal(fs.readFileSync(upgrades(), "utf8").replace(/^\/\/.*\n/gm, ""), 'Unattended-Upgrade::Allowed-Origins:: "apt.postgresql.org:noble-pgdg";\n');
    });

    it("tools that cannot be installed leave no repository: a later apt upgrade would take the library from it", async () => {
      const scene = server({ installed: { libpq5: "16.16-0ubuntu1", "libpq-dev": "16.16-0ubuntu1" } });
      scene.box.fail = (_cmd, args) => (args.includes("install") ? failure("The following packages will be REMOVED:\n  libpq-dev\nE: Packages need to be removed but remove is disabled.") : undefined);
      await assert.rejects(installTools(scene.ctx, "postgresql-client-18"), /gagal dipasang: E: .*libpq-dev/);
      assert.deepEqual(mine(), NONE);
      assert.deepEqual(changes(scene.fake.calls), [REFRESH, `${APT_GET} install --no-install-recommends --no-remove postgresql-client-18 libpq5`, REFRESH]);
    });

    it("tools that were there before keep their repository when an update or the other version fails", async () => {
      const scene = await withTools();
      scene.box.fail = (_cmd, args) => (args.includes("install") ? failure("E: no") : undefined);
      await assert.rejects(installTools(scene.ctx, "postgresql-client-17"), /gagal dipasang/);
      assert.deepEqual(mine(), ALL);
    });

    it("cleanTools takes away a repository without tools, after Ubuntu's library is back", async () => {
      const scene = await withTools();
      await cleanTools(scene.ctx);
      assert.deepEqual([mine(), changes(scene.fake.calls)], [ALL, []]);
      scene.box.packages.delete("postgresql-client-18");
      await cleanTools(scene.ctx);
      assert.deepEqual([mine(), changes(scene.fake.calls)], [NONE, [UBUNTU_LIBRARY, REFRESH_SHORT]]);
      scene.fake.calls.length = 0;
      await cleanTools(scene.ctx);
      assert.deepEqual(scene.fake.calls, []);
    });

    it("cleanTools leaves the repository when it cannot do that, so the library still gets updates, or when dpkg gives no answer", async () => {
      const scene = await withTools();
      scene.box.packages.delete("postgresql-client-18");
      scene.box.fail = (_cmd, args) => (args.includes("install") ? failure("E: Packages need to be removed but remove is disabled.") : undefined);
      await cleanTools(scene.ctx);
      assert.deepEqual(mine(), ALL);
      assert.match(scene.fake.logs.join("\n"), /^! .*libpq5.*remove is disabled/m);
      scene.box.fail = (cmd) => (cmd === "dpkg-query" ? failure("no", 2) : undefined);
      await cleanTools(scene.ctx);
      assert.deepEqual(mine(), ALL);
    });

    it("cleanTools leaves the library to a repository of the owner, whatever its suite, and the key when that names it", async () => {
      for (const [suite, option, left] of /** @type {const} */ ([["noble-pgdg", "", false], ["noble-pgdg-testing", "", false], ["noble-pgdg-testing", `[signed-by=${env.paths.postgresKeyring}] `, true]])) {
        const scene = await withTools();
        scene.box.packages.delete("postgresql-client-18");
        const own = path.join(env.paths.aptDir, "sources.list.d", "pgdg.list");
        fs.writeFileSync(own, `deb ${option}https://apt.postgresql.org/pub/repos/apt ${suite} main\n`);
        await cleanTools(scene.ctx);
        assert.deepEqual([mine(), changes(scene.fake.calls)], [[false, false, false, left], [REFRESH_SHORT]], `${suite} ${option}`);
        // The key alone is no reason to look again.
        await cleanTools(scene.ctx);
        assert.deepEqual(changes(scene.fake.calls), [REFRESH_SHORT]);
        fs.rmSync(own);
      }
    });

    it("cleanTools gives up after 30 seconds when another program uses apt, and the next time does it", async () => {
      const scene = await withTools();
      scene.box.packages.delete("postgresql-client-18");
      let now = Date.parse("2026-12-25T00:00:00Z");
      const start = now;
      scene.ctx.sys.now = () => new Date(now);
      scene.ctx.sys.sleep = async (/** @type {number} */ ms) => void (now += ms);
      /** @type {string[]} */
      const timeouts = [];
      scene.box.fail = (cmd, args) => {
        if (cmd !== "env") return undefined;
        timeouts.push(args.find((arg) => arg.startsWith("DPkg::Lock::Timeout=")) ?? "");
        return failure("E: Could not get lock /var/lib/dpkg/lock-frontend");
      };
      await cleanTools(scene.ctx);
      assert.equal(now - start, 30_000);
      assert.deepEqual([...new Set(timeouts)], ["DPkg::Lock::Timeout=30"]);
      assert.deepEqual(mine(), ALL);
      assert.match(scene.fake.logs.at(-1) ?? "", /^! .*tetap ada.*Could not get lock/);
      scene.box.fail = () => undefined;
      await cleanTools(scene.ctx);
      assert.deepEqual(mine(), NONE);
    });

    it("cleanTools does nothing while tools are being installed, and a second installation is refused", async () => {
      const scene = server();
      let during = 0;
      const other = { paths: env.paths, sys: { ...scene.fake.sys, sleep: async () => {} } };
      scene.box.fail = (_cmd, args) => (args.includes("install") && during++ === 0 ? failure("E: Could not get lock /var/lib/dpkg/lock-frontend") : undefined);
      /** @type {unknown[]} */
      const seen = [];
      scene.ctx.sys.sleep = async () => {
        await cleanTools(other);
        seen.push(mine());
        await assert.rejects(installTools(other, "postgresql-client-17"), /sedang dipasang/);
      };
      await installTools(scene.ctx, "postgresql-client-18");
      assert.deepEqual([seen, mine()], [[ALL], ALL]);
    });

    it("removing a service also takes away a repository whose tools are gone", async () => {
      const scene = await withTools();
      await installService(scene.ctx, "mariadb", { consent: false });
      scene.box.packages.delete("postgresql-client-18");
      await removeService(scene.ctx, "mariadb");
      assert.deepEqual(mine(), NONE);
    });

    it("a repository that cannot be reached is taken away again, unless tools came from it before", async () => {
      const scene = server();
      scene.box.fail = (_cmd, args) => (args.includes("update") ? ok(UNREACHABLE) : undefined);
      await assert.rejects(installTools(scene.ctx, "postgresql-client-18"), /^RuntimeError: postgresql-client-18 gagal dipasang: daftar paket apt\.postgresql\.org tidak dapat diambil/);
      assert.deepEqual(mine(), NONE);
      assert.deepEqual(changes(scene.fake.calls), [REFRESH, REFRESH]);
      scene.box.fail = () => undefined;
      await installTools(scene.ctx, "postgresql-client-17");
      scene.box.fail = (_cmd, args) => (args.includes("update") ? ok(UNREACHABLE) : undefined);
      await assert.rejects(installTools(scene.ctx, "postgresql-client-18"), /tidak dapat diambil/);
      assert.deepEqual(mine(), ALL);
    });

    it("the repository of the owner is used as it is: two entries with other keys would stop every apt-get", async () => {
      const scene = server();
      const own = path.join(env.paths.aptDir, "sources.list.d", "pgdg.list");
      fs.mkdirSync(path.dirname(own), { recursive: true });
      const text = "deb [signed-by=/usr/share/postgresql-common/pgdg/apt.postgresql.org.asc] https://apt.postgresql.org/pub/repos/apt noble-pgdg main\n";
      fs.writeFileSync(own, text);
      await installTools(scene.ctx, "postgresql-client-18");
      assert.deepEqual([mine(), fs.readFileSync(own, "utf8")], [NONE, text]);
      // One that is switched off, or for another Ubuntu, does not count.
      fs.writeFileSync(own, `# ${text}${text.replace("noble", "jammy")}`);
      await installTools(scene.ctx, "postgresql-client-18");
      assert.deepEqual(mine(), ALL);
    });
  });
});

describe("jobs and the operation db-services", () => {
  /** @param {ReturnType<typeof server>} scene @param {import("../lib/jobs.js").JobType} type @param {unknown} args */
  const run = async (scene, type, args) => {
    const { id } = await startJob(scene.ctx, { type, target: null, actor: "budi", args });
    const done = await runJob(scene.ctx, id);
    return { ...done, text: readJob(scene.ctx, id, 0).text };
  };

  it("db-install and db-uninstall are jobs of the server, db-tools of a space", async () => {
    assert.deepEqual(["db-install", "db-uninstall", "db-tools"].map((type) => jobScope(/** @type {any} */ (type), null)), ["server", "server", "space"]);
    const scene = server();
    const installed = await run(scene, "db-install", { engine: "mariadb", consent: false });
    assert.deepEqual([installed.status, installed.error, installed.target, installed.space], ["ok", null, "MariaDB", null]);
    assert.match(installed.text, /✓ MariaDB terpasang/);
    // What was only asked is not in the log.
    assert.doesNotMatch(installed.text, /LISTEN|installed 1:|3306/);
    const removed = await run(scene, "db-uninstall", { engine: "mariadb" });
    assert.deepEqual([removed.status, removed.error, find(scene, "mariadb")?.state], ["ok", null, "absent"]);
    const tools = await run(scene, "db-tools", { tool: "postgresql-client-16" });
    assert.deepEqual([tools.status, tools.target, tools.space], ["ok", "postgresql-client-16", "main"]);
  });

  it("db-tools for 17 and 18 changes the server, so it is a job of the server: no member starts it", async () => {
    await createSpace({ paths: env.paths, sys: fakeSystem().sys }, { name: "Budi", limits: null });
    const scene = server();
    const newer = await run(scene, "db-tools", { version: 18 });
    assert.deepEqual([newer.status, newer.error, newer.target, newer.space], ["ok", null, "PostgreSQL 18", null]);
    const before = scene.fake.calls.length;
    const ask = (/** @type {unknown} */ args, /** @type {unknown} */ spaces) => handleRequest({ op: "job-start", type: "db-tools", args, spaces, actor: "budi" }, { paths: env.paths, sys: scene.fake.sys, admin: true });
    for (const args of [{ version: 18 }, { version: 17, tool: "mariadb-client" }, { version: null }, { tool: "postgresql-client-18" }]) {
      const answer = await ask(args, ["main"]);
      assert.equal(answer.ok, false, JSON.stringify(args));
      assert.deepEqual(scene.fake.calls.slice(before), []);
    }
    assert.equal((await ask({ tool: "mariadb-client" }, ["main"])).ok, true);
  });

  it("a job that needs consent fails with the reason", async () => {
    meminfo(961, 150);
    const failed = await run(server(), "db-install", { engine: "postgres", consent: false });
    assert.equal(failed.status, "failed");
    assert.match(failed.error ?? "", /Setujui lebih dahulu/);
  });

  it("wrong arguments are refused before anything is recorded", async () => {
    const scene = server();
    for (const [type, args, message] of /** @type {[any, unknown, RegExp][]} */ ([
      ["db-install", { engine: "mysql", consent: true }, /engine harus/],
      ["db-install", { engine: "postgres" }, /consent/],
      ["db-uninstall", { engine: "postgres", purge: true }, /tidak dikenal: purge/],
      ["db-tools", { tool: "postgresql-client-18" }, /alat tidak dikenal/],
      ["db-tools", { version: 16 }, /17 atau 18/],
      ["db-tools", { version: 19 }, /17 atau 18/],
      ["db-tools", { version: "18" }, /version/],
      ["db-tools", { version: 18, tool: "mariadb-client" }, /tidak dikenal: tool/],
    ])) {
      await assert.rejects(startJob(scene.ctx, { type, target: null, actor: "budi", args }), message);
    }
    assert.equal(fs.existsSync(env.paths.jobs), false);
  });

  it("db-services answers a space without any number of the server", async () => {
    await createSpace({ paths: env.paths, sys: fakeSystem().sys }, { name: "Budi", limits: null });
    const scene = server({ installed: { "postgresql-16": "16.10" } });
    scene.box.databases.postgres = 2;
    const response = await handleRequest({ op: "db-services", spaces: ["main"], actor: "budi" }, { paths: env.paths, sys: scene.fake.sys, admin: true });
    assert.deepEqual(response, {
      ok: true,
      data: {
        services: [
          { engine: "postgres", state: "existing", product: "postgres", version: "16.10", port: 5432, running: true, problem: null },
          { engine: "mariadb", state: "absent", product: "mariadb", version: null, port: null, running: false, problem: null },
        ],
      },
    });
  });
});
