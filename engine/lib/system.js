// @ts-check
// Semua efek samping (perintah, HTTP, waktu, log) lewat objek System, supaya test bisa
// menggantinya tanpa menyentuh systemd/Caddy sungguhan.
import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import net from "node:net";
import path from "node:path";
import { pipeline } from "node:stream/promises";

/** @typedef {{ status: number, stdout: string, stderr: string }} RunResult */
/** @typedef {(cmd: string, args: string[], opts?: { input?: string }) => RunResult} Run */

/**
 * @typedef {object} System
 * @property {Run} run
 * @property {Pipe} pipe
 * @property {(url: string, timeoutMs: number) => Promise<number>} httpStatus 0 kalau gagal terhubung
 * @property {(ms: number) => Promise<void>} sleep
 * @property {() => Date} now
 * @property {() => number} monotonic milliseconds for measuring how long something takes: never jumps with the clock of the server
 * @property {(message: string) => void} log
 */

/** @type {Run} */
function runOnce(cmd, args, opts = {}) {
  const result = spawnSync(cmd, args, {
    encoding: "utf8",
    input: opts.input,
    maxBuffer: 16 * 1024 * 1024,
  });
  if (result.error) return { status: 127, stdout: "", stderr: result.error.message };
  return { status: result.status ?? 1, stdout: result.stdout ?? "", stderr: result.stderr ?? "" };
}

/**
 * What systemctl says when systemd starts itself again, as it does while some packages are installed. The services run on;
 * without another try, a healthy app would count as stopped and its deployment would be undone.
 */
const SYSTEMD_AWAY_RE =
  /Transport endpoint is not connected|Connection reset by peer|disconnected from message bus|D-Bus connection terminated/;
const SYSTEMD_AWAY_TRIES = 50;
const SYSTEMD_AWAY_PAUSE_MS = 200;

/** @type {Run} */
export function realRun(cmd, args, opts = {}) {
  let result = runOnce(cmd, args, opts);
  if (cmd !== "systemctl") return result;
  // Also for commands that change something: each of them may be given twice.
  for (let left = SYSTEMD_AWAY_TRIES; left > 0 && result.status !== 0 && SYSTEMD_AWAY_RE.test(result.stderr); left--) {
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, SYSTEMD_AWAY_PAUSE_MS);
    result = runOnce(cmd, args, opts);
  }
  return result;
}

/** @typedef {(cmd: string, args: string[], onData: (data: Buffer) => void) => Promise<number>} Stream hasil: kode keluar */

/**
 * Jalankan perintah dan teruskan keluarannya selagi berjalan. stdout dan stderr lewat satu pipa supaya urutannya
 * tetap; Node tidak bisa memberi satu pipa untuk keduanya, jadi sh yang menyambungkannya. Perintah dan argumennya
 * hanya lewat "$@", tidak pernah dibaca sh sebagai skrip.
 * @type {Stream}
 */
export function realStream(cmd, args, onData) {
  return new Promise((resolve, reject) => {
    const child = spawn("/bin/sh", ["-c", 'exec "$@" 2>&1', "sh", cmd, ...args], { stdio: ["ignore", "pipe", "ignore"] });
    child.stdout.on("data", onData);
    child.on("error", reject);
    child.on("close", (code) => resolve(code ?? 1));
  });
}

/**
 * @typedef {(cmd: string, args: string[], opts?: { source?: AsyncIterable<Buffer | string>, output?: string, stop?: () => Promise<void>, hold?: boolean }) => Promise<RunResult>} Pipe
 *   source: written to its input while it runs; output: a new file for its stdout, 600, removed when the source breaks off;
 *   stop: for a command that only starts another process, such as systemd-run: ends that process when the source breaks
 *   off, before it can see the end of its input. When it fails, the input stays open until the command ends, so that
 *   process must have a time limit of its own; hold: after the source the input stays open until the command ends, so that
 *   whoever reads it knows when this process is gone
 */

/** What is kept of stdout (its start) and of stderr (its end, where a failure is explained). */
const PIPE_KEEP_BYTES = 64 * 1024;

/**
 * Run a command with input or output of any size, which never is in memory as a whole. A command that ends before it has
 * read everything is no failure of its own; a source that breaks off is: the command would take that for the end.
 * @type {Pipe}
 */
export async function realPipe(cmd, args, { source, output, stop, hold = false } = {}) {
  const { O_CREAT, O_EXCL, O_NOFOLLOW, O_WRONLY } = fs.constants;
  const file = output === undefined ? null : fs.openSync(output, O_WRONLY | O_CREAT | O_EXCL | O_NOFOLLOW, 0o600);
  try {
    return await new Promise((resolve, reject) => {
      const child = spawn(cmd, args, { stdio: [source === undefined ? "ignore" : "pipe", file ?? "pipe", "pipe"] });
      let stdout = Buffer.alloc(0);
      let stderr = Buffer.alloc(0);
      child.stdout?.on("data", (/** @type {Buffer} */ data) => {
        if (stdout.length < PIPE_KEEP_BYTES) stdout = Buffer.concat([stdout, data]).subarray(0, PIPE_KEEP_BYTES);
      });
      child.stderr?.on("data", (/** @type {Buffer} */ data) => {
        stderr = Buffer.concat([stderr, data]).subarray(-PIPE_KEEP_BYTES);
      });
      /** @type {{ error: unknown } | null} */
      let broken = null;
      const closed = new Promise((ended) => child.on("close", ended));
      if (source !== undefined && child.stdin !== null) {
        const watched = async function* () {
          try {
            yield* source;
          } catch (error) {
            broken = { error };
            // The input stays open until this function ends.
            await stop?.().catch(() => closed);
            child.kill();
            throw error;
          }
        };
        pipeline(watched, child.stdin, { end: !hold }).catch(() => {}); // in `broken`, or the command stopped reading
      }
      child.on("error", (error) => resolve({ status: 127, stdout: "", stderr: error.message }));
      child.on("close", (code) => {
        if (broken !== null) reject(broken.error);
        else resolve({ status: code ?? 1, stdout: stdout.toString("utf8"), stderr: stderr.toString("utf8") });
      });
    });
  } catch (error) {
    if (output !== undefined) fs.rmSync(output, { force: true });
    throw error;
  } finally {
    if (file !== null) fs.closeSync(file);
  }
}

/** Limits for the rest of an answer of which only the status counts. */
const REST_MAX_MS = 1_000;
const REST_MAX_BYTES = 10 * 1024 * 1024;

/**
 * Reads an answer to its end and throws it away. A server that is cut off writes a line about it in the log of the app
 * (Caddy: "aborting with incomplete response"), and after a failed health check those lines would push the app's own
 * error out of the deployment log. An answer without an end is cut off after all.
 * @param {ReadableStream<Uint8Array> | null} body
 */
async function readToEnd(body) {
  if (body === null) return;
  const reader = body.getReader();
  const stop = () => reader.cancel().catch(() => {});
  const timer = setTimeout(stop, REST_MAX_MS);
  try {
    for (let size = 0; size < REST_MAX_BYTES; ) {
      const { done, value } = await reader.read();
      if (done) return;
      size += value.length;
    }
  } catch {
    // Broken off, or the time of the caller is up: the status is known already.
  } finally {
    clearTimeout(timer);
    await stop();
  }
}

/** @returns {System} */
export function realSystem() {
  // Bawaan Node memutus setiap percobaan sambungan setelah 250 ms: terlalu singkat untuk server yang jauh dari tujuannya.
  net.setDefaultAutoSelectFamilyAttemptTimeout(3000);
  return {
    run: realRun,
    pipe: realPipe,
    httpStatus: async (url, timeoutMs) => {
      try {
        const res = await fetch(url, { signal: AbortSignal.timeout(timeoutMs), redirect: "manual" });
        await readToEnd(res.body);
        return res.status;
      } catch {
        return 0;
      }
    },
    sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
    now: () => new Date(),
    monotonic: () => performance.now(),
    log: (message) => console.log(message),
  };
}

/** Perintah sistem yang gagal; pesannya memuat perintah dan alasannya, jadi argumennya tidak boleh berisi rahasia. */
export class CommandError extends Error {}

/**
 * Jalankan perintah; lempar CommandError kalau gagal.
 * @param {Run} run
 * @param {string} cmd
 * @param {string[]} args
 * @param {{ input?: string }} [opts]
 */
export function must(run, cmd, args, opts) {
  const result = run(cmd, args, opts);
  if (result.status !== 0) {
    const detail = (result.stderr || result.stdout).trim().slice(-800);
    throw new CommandError(`${cmd} ${args.join(" ")} gagal (kode ${result.status})${detail ? `:\n${detail}` : ""}`);
  }
  return result;
}

/**
 * Lokasi file platform. `root` hanya diganti di test (folder sementara).
 * @param {string} [root]
 */
export function platformPaths(root = "/") {
  const at = (/** @type {string[]} */ ...parts) => path.join(root, ...parts);
  return {
    root,
    apps: at("srv", "apps"),
    caddyfile: at("etc", "caddy", "Caddyfile"),
    caddySites: at("etc", "caddy", "sites"),
    /** Potongan blok global Caddyfile (`import global.d/*.caddy`), mis. default_sni pintu IP panel. */
    caddyGlobalDir: at("etc", "caddy", "global.d"),
    /** Situs pintu masuk panel (pintu domain + pintu IP), ditulis `shiplite panel-deploy` dari panel.json. */
    panelSite: at("etc", "caddy", "sites", "_panel.caddy"),
    /** `default_sni <ip>` untuk pintu IP panel (klien tidak mengirim SNI saat membuka alamat IP). */
    panelGlobal: at("etc", "caddy", "global.d", "panel.caddy"),
    systemdDir: at("etc", "systemd", "system"),
    /** Crontab per user (<user>), kalau cron terpasang; dihapus bersama app-nya (lib/app-admin.js). */
    cronSpool: at("var", "spool", "cron", "crontabs"),
    /** Satu berkas per user yang `systemd --user`-nya jalan tanpa login; dihapus bersama app-nya. */
    lingerDir: at("var", "lib", "systemd", "linger"),
    deployAuthorizedKeys: at("home", "deploy", ".ssh", "authorized_keys"),
    hostKey: at("etc", "ssh", "ssh_host_ed25519_key.pub"),
    backupConfig: at("etc", "shiplite", "backup.json"),
    /** Kunci publik, .env ikut, retensi, endpoint, dan region selama penyimpanan diputuskan (lib/backup-admin.js); tanpa kredensial. */
    backupKept: at("etc", "shiplite", "backup-kept.json"),
    dnsConfig: at("etc", "shiplite", "dns.json"),
    /** Mode DNS per domain, {"<domain>": "auto" | "manual"} (lib/dns-modes.js); penulisannya lewat dnsModesLock. */
    dnsModes: at("etc", "shiplite", "dns-modes.json"),
    /** Space of a mode, {"<domain>": "<id>" | null} (lib/dns-modes.js); no entry = main, null = nobody. A file of its own,
     * because 0.5 refuses dnsModes when it has anything but modes. Written inside dnsModesLock. */
    dnsModeSpaces: at("etc", "shiplite", "dns-mode-spaces.json"),
    dnsModesLock: at("var", "lib", "shiplite", "dns-modes.lock"),
    /** GitHub App milik pengguna beserta kuncinya (root, 600), dan hash `state` yang menunggu GitHub; keduanya ditulis
     * lib/github-admin.js di dalam githubLock. */
    githubConfig: at("etc", "shiplite", "github.json"),
    githubPending: at("var", "lib", "shiplite", "github-pending.json"),
    githubLock: at("var", "lib", "shiplite", "github.lock"),
    /** List of spaces (root, 600), written inside spacesLock; connections of every space but main in spacesDir/<id>
     * and its state in spacesState/<id>, both 700 (lib/spaces.js). */
    spaces: at("etc", "shiplite", "spaces.json"),
    spacesDir: at("etc", "shiplite", "spaces"),
    spacesState: at("var", "lib", "shiplite", "spaces"),
    spacesLock: at("var", "lib", "shiplite", "spaces.lock"),
    /** Databases of the space with their passwords (root, 600), written inside databasesLock (lib/databases.js). */
    databases: at("etc", "shiplite", "databases.json"),
    databasesLock: at("var", "lib", "shiplite", "databases.lock"),
    /** One database is made at a time on this server, whatever its space (lib/db-sql.js). */
    databaseServerLock: at("var", "lib", "shiplite", "database-server.lock"),
    setupConfig: at("etc", "shiplite", "setup.json"),
    /** Status pintu panel ({"version": 3, ip, ipOpen, domain, access, tunnel, ipTls}; versi 2 tanpa tunnel, versi
     * lama: {"domain": …}); ada setelah sudo shiplite panel-deploy pertama, dipakai install.sh untuk pasang ulang. */
    panelConfig: at("etc", "shiplite", "panel.json"),
    /** Kode Shiplite terpasang (bin/, lib/); perintah di /usr/local/bin adalah symlink ke sini. */
    libDir: at("usr", "local", "lib", "shiplite"),
    /** Versi terpasang, mis. 0.1.0 (dari paket rilis; checkout dev bisa tanpa file ini). */
    versionFile: at("usr", "local", "lib", "shiplite", "VERSION"),
    /** Commit git paket terpasang (40 heksa; hanya ada di paket rilis). */
    commitFile: at("usr", "local", "lib", "shiplite", "COMMIT"),
    /** Panel siap pakai dari paket rilis: dist/, node_modules/, package.json, deploy.template.json. */
    panelBundle: at("usr", "local", "lib", "shiplite", "panel"),
    /** Runtime terpasang: <runtimes>/<bahasa>/<versi>. */
    runtimes: at("opt", "runtimes"),
    /** Storage sertifikat Caddy dari paket Ubuntu (user caddy, HOME=/var/lib/caddy). */
    caddyCertificates: at("var", "lib", "caddy", ".local", "share", "caddy", "certificates"),
    backupState: at("var", "lib", "shiplite", "backup-state.json"),
    /** Kunci pencadangan (satu pencadangan pada satu waktu) dan penulisan authorized_keys (lib/lock.js). */
    backupLock: at("var", "lib", "shiplite", "backup.lock"),
    keysLock: at("var", "lib", "shiplite", "keys.lock"),
    /** Versi Node terbaru dari nodejs.org, paling lama 24 jam (lib/runtime-install.js). */
    nodeLatest: at("var", "lib", "shiplite", "node-latest.json"),
    /** Catatan dan log pekerjaan panel, 700; rahasianya hanya di tmpfs, 700 (lib/jobs.js). */
    jobs: at("var", "lib", "shiplite", "jobs"),
    jobSecrets: at("run", "shiplite", "jobs"),
    /** What happened to the database services since the server started (lib/db-health.js). */
    databaseHealth: at("run", "shiplite", "db-health.json"),
    backupTmp: at("var", "tmp", "shiplite-backup"),
    nodeBin: "/usr/bin/node",
    /** Dari paket cloudflared; dipakai tunnel panel (lib/tunnel.js). */
    cloudflaredBin: at("usr", "bin", "cloudflared"),
    /** + versi dari deploy.json, mis. /usr/bin/python3.12 (paket python3 Ubuntu). */
    pythonPrefix: "/usr/bin/python",
    /** + version from deploy.json, such as /usr/bin/php8.4 (package php8.4-cli). */
    phpPrefix: "/usr/bin/php",
    /** + version from deploy.json, such as /usr/sbin/php-fpm8.4 (package php8.4-fpm). */
    phpFpmPrefix: "/usr/sbin/php-fpm",
    /** Settings of apt; the source and the pin of the PHP packages are in here, their key is phpKeyring (lib/php-packages.js). */
    aptDir: at("etc", "apt"),
    phpKeyring: at("usr", "share", "keyrings", "shiplite-php.asc"),
    /** Key of the repository with the client programs of PostgreSQL 17 and 18 (lib/db-service.js). */
    postgresKeyring: at("usr", "share", "keyrings", "shiplite-postgresql.asc"),
    /** Perintah paksa key deploy di authorized_keys; meneruskan ke deployBin lewat sudo. */
    deploySsh: "/usr/local/bin/shiplite-deploy-ssh",
    /** Satu-satunya perintah yang boleh dijalankan user deploy lewat sudo (sudoers). */
    deployBin: "/usr/local/bin/shiplite-deploy",
    /** Pelaksana satu pekerjaan panel, dinyalakan lewat systemd-run (lib/jobs.js). */
    jobBin: "/usr/local/bin/shiplite-job",
    shipliteBin: "/usr/local/bin/shiplite",
    /** Socket agent untuk app yang diberi `shiplite agent-access` (shiplite-agent.socket). */
    agentSocket: "/run/shiplite/agent.sock",
    /** Socket agent khusus panel: operasi di atas + lib/agent-admin.js (shiplite-admin.socket). */
    adminSocket: "/run/shiplite/admin.sock",
    /** Folder milik platform di dalam tiap release app (relatif; config yang dibuat saat deploy). */
    platformDir: ".shiplite",
  };
}

/** @typedef {ReturnType<typeof platformPaths>} PlatformPaths */

/**
 * RAM, swap and disk of the server in MB. 0 = none, or it cannot be read.
 * @param {PlatformPaths} paths
 */
export function serverSize({ root }) {
  /** @template T @param {() => T} read @param {T} otherwise */
  const attempt = (read, otherwise) => {
    try {
      return read();
    } catch {
      return otherwise;
    }
  };
  const memory = attempt(() => fs.readFileSync(path.join(root, "proc", "meminfo"), "utf8"), "");
  const mb = (/** @type {string} */ key) => Math.floor(Number(new RegExp(`^${key}:\\s+(\\d+) kB$`, "m").exec(memory)?.[1] ?? 0) / 1024);
  const diskBytes = attempt(() => {
    const { blocks, bsize } = fs.statfsSync(root);
    return blocks * bsize;
  }, 0);
  return { memoryMb: mb("MemTotal"), swapMb: mb("SwapTotal"), diskMb: Math.floor(diskBytes / 1024 ** 2) };
}
