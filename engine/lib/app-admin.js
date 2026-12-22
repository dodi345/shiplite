// @ts-check
// Daftar, ganti key, dan hapus app; pesanan port; periksa isian deploy.json. Mengembalikan data: pertanyaan dan teks
// terminal ada di cli.js. Private key hanya ada di nilai balik registerApp, tidak pernah dicatat di sini.
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { activeManifestsOfOthers, APP_LOCK_WAIT_MS, withAppLock } from "./deploy.js";
import { pruneAppDns } from "./dns.js";
import { listeningPorts } from "./doctor.js";
import { DeployError } from "./errors.js";
import { authorizedKeyLine, generateAppKey, hostKeyValue, updateAuthorizedKeys, withoutAppKey } from "./keys.js";
import { conflicts, isService, ManifestError, NAME_RE, parseManifest } from "./manifest.js";
import { detectIp, PANEL_NAME, readPanelState } from "./panel.js";
import { appPaths, appsByRepo, createAppAccount, isRegistered, listAppNames, originProblem, readActiveManifest, reservedPort } from "./registry.js";
import { runtimeOf } from "./runtime.js";
import { installedFull } from "./runtime-install.js";
import { must } from "./system.js";
import { installedWorkers, workerUnit } from "./workers.js";

/** @typedef {import("./system.js").PlatformPaths} PlatformPaths */
/** @typedef {import("./system.js").System} System */
/** @typedef {{ paths: PlatformPaths, sys: System }} Context */
/** @typedef {Context & { cloudflare?: (apiToken: string) => import("./cloudflare.js").CloudflareClient }} RemoveContext */
/** @typedef {{ port: number, app: string, how: "dipakai" | "dipesan" }} PortClaim */

const CALLER_WORKFLOW = new URL("../templates/caller-workflow.yml", import.meta.url);

/**
 * Isi .github/workflows/deploy.yml untuk repositori yang branch utamanya `branch`. Nama branch ditulis sebagai teks YAML
 * berkutip tunggal, dan karakter pola filter GitHub di dalamnya di-escape supaya dicocokkan apa adanya.
 * @param {string} branch
 * @returns {string}
 */
export function callerWorkflow(branch) {
  // "${{" dibaca GitHub sebagai ekspresi di mana pun dalam workflow, juga di dalam kutipan.
  if (branch === "" || branch.includes("${{") || /[\p{Cc}\u2028\u2029]/u.test(branch)) throw new DeployError("nama branch tidak valid");
  const quoted = branch.replace(/[*?+[!\\]/g, "\\$&").replaceAll("'", "''");
  // Komentar di awal templat hanya untuk yang menyalinnya dari repo Shiplite.
  const template = fs.readFileSync(CALLER_WORKFLOW, "utf8").replace(/^(?:#.*\n)+/, "");
  return template.replace("{branch}", () => quoted);
}

/** Usulan port dimulai dari sini. */
const FIRST_PORT = 4500;

/** @param {unknown} port @returns {port is number} sama dengan batas parseManifest */
const isPort = (port) => typeof port === "number" && Number.isInteger(port) && port >= 1024 && port <= 65535;

/**
 * Port milik app lain: port manifest aktif; pesanan hanya dihitung selama app itu belum punya manifest aktif.
 * @param {PlatformPaths} paths
 * @param {string} [self] app yang tidak dihitung
 * @returns {PortClaim[]}
 */
function portClaims(paths, self) {
  /** @type {PortClaim[]} */
  const claims = [];
  for (const app of listAppNames(paths)) {
    if (app === self) continue;
    const manifest = readActiveManifest(paths, app);
    if (isService(manifest)) claims.push({ port: manifest.port, app, how: "dipakai" });
    else if (manifest === null) {
      const port = reservedPort(paths, app);
      if (port !== null) claims.push({ port, app, how: "dipesan" });
    }
  }
  return claims;
}

/** @param {PortClaim} claim */
const claimText = (claim) => `port ${claim.port} sudah ${claim.how} app "${claim.app}"`;

/**
 * Port app ini sendiri: port manifest aktif, atau pesanannya sebelum deploy pertama.
 * @param {PlatformPaths} paths
 * @param {string} name
 */
export function appPort(paths, name) {
  const manifest = readActiveManifest(paths, name);
  if (manifest === null) return reservedPort(paths, name);
  return isService(manifest) ? manifest.port : null;
}

/**
 * Port terkecil mulai 4500 yang tidak dipakai, tidak dipesan, dan tidak didengarkan proses mana pun.
 * @param {Context} ctx
 */
export function suggestPort(ctx) {
  const taken = new Set(portClaims(ctx.paths).map((c) => c.port));
  const listening = listeningPorts(ctx.sys);
  let port = FIRST_PORT;
  while (taken.has(port) || listening?.has(String(port))) port += 1;
  return port;
}

/**
 * One repository serves one app; the caller holds the authorized_keys lock when it is going to write the result.
 * @param {PlatformPaths} paths
 * @param {string} name
 * @param {import("./registry.js").AppRepo} repo
 */
export function checkRepoFree(paths, name, repo) {
  const owner = appsByRepo(paths).get(repo.id);
  if (owner !== undefined && owner !== name) throw new DeployError(`repositori ${repo.fullName} sudah dipakai aplikasi "${owner}"`);
}

/**
 * Daftarkan app (atau ganti key deploy-nya). Semua pemeriksaan, akun, pesanan port, dan authorized_keys terjadi di
 * dalam kunci authorized_keys: dua pendaftaran tidak bisa mendapat port yang sama, dan app yang baru saja dihapus
 * tidak mendapat key lagi.
 * @param {Context} ctx
 * @param {string} name
 * @param {{ rotateKey?: boolean, port?: number, key?: boolean, origin?: Partial<import("./registry.js").AppOrigin> }} opts
 *   port: reserved until the first deployment; key false: no deployment key (privateKey ""), github-setup creates it later;
 *   origin: the caller has verified its repo with GitHub. All three are for new apps only.
 * @returns {Promise<{ name: string, privateKey: string, hostKey: string, addresses: string[], port: number | null }>}
 */
export async function registerApp(ctx, name, opts) {
  const { paths, sys } = ctx;
  if (!NAME_RE.test(name)) throw new DeployError("nama app: huruf kecil/angka/'-', diawali huruf, 2–31 karakter");
  const wasRegistered = isRegistered(paths, name);
  // Panel dipasang dari paket rilis, bukan dari GitHub: key deploy untuknya hanya menjadi jalan masuk tambahan.
  if (name === PANEL_NAME && (wasRegistered || opts.rotateKey)) {
    throw new DeployError(`"${PANEL_NAME}" tidak memakai key deploy; pasang atau perbarui dengan: sudo shiplite panel-deploy`);
  }
  const { origin = {} } = opts;
  const problem = originProblem(origin);
  if (problem !== null) throw new DeployError(problem);
  let privateKey = "";
  let hostKey = "";
  let created = false;
  /** @param {string} text */
  const change = (text) => {
    const exists = isRegistered(paths, name);
    if (exists && !opts.rotateKey) {
      throw new DeployError(`app "${name}" sudah terdaftar. Buat key deploy baru: sudo shiplite register ${name} --rotate-key`);
    }
    if (!exists) {
      // Dihapus selagi menunggu kunci: jangan hidupkan lagi.
      if (wasRegistered) throw new DeployError(`app "${name}" belum terdaftar`);
      if (opts.port !== undefined) {
        if (!isPort(opts.port)) throw new DeployError("port: bilangan bulat 1024–65535");
        const claim = portClaims(paths, name).find((c) => c.port === opts.port);
        if (claim) throw new DeployError(claimText(claim));
      }
      if (origin.repo) checkRepoFree(paths, name, origin.repo);
    }
    // Yang bisa gagal dikerjakan sebelum akun dibuat, supaya tidak tertinggal app tanpa key.
    hostKey = hostKeyValue(fs.readFileSync(paths.hostKey, "utf8"));
    let line = "";
    if (exists || opts.key !== false) {
      const key = generateAppKey(ctx, name);
      privateKey = key.privateKey;
      line = `${authorizedKeyLine(name, key.publicKey, paths.deploySsh)}\n`;
    }
    if (!exists) created = createAppAccount(ctx, name, { reservedPort: opts.port, origin });
    return `${withoutAppKey(text, name)}${line}`;
  };
  await updateAuthorizedKeys(ctx, change, {
    // Pendaftaran baru tanpa key dibatalkan (data dan .env tetap), supaya bisa langsung dicoba lagi.
    failed: () => {
      if (created) fs.rmSync(appPaths(paths, name).registration, { force: true });
    },
  });
  return {
    name,
    privateKey,
    hostKey,
    addresses: sys.run("hostname", ["-I"]).stdout.trim().split(/\s+/).filter(Boolean),
    port: appPort(paths, name),
  };
}

/**
 * @param {RemoveContext} ctx
 * @param {string} name
 * @param {{ purge: boolean }} opts purge: termasuk data dan user sistem
 */
export async function removeApp(ctx, name, opts) {
  if (!isRegistered(ctx.paths, name)) throw new DeployError(`app "${name}" belum terdaftar`);
  await withAppLock(ctx, name, "remove", APP_LOCK_WAIT_MS, () => removeUnlocked(ctx, name, opts));
}

/**
 * Cabut akses ke socket admin. Tanpa --purge user app-panel tetap ada, dan app lain yang nanti memakai nama itu tidak
 * boleh mewarisinya; `panel-deploy` memberikannya lagi.
 * @param {System} sys
 * @param {string} user
 */
function leaveAdminGroup(sys, user) {
  const { status, stderr } = sys.run("gpasswd", ["-d", user, "platform-admin"]);
  // 3 = bukan anggota, atau grupnya tidak ada.
  if (status !== 0 && status !== 3) sys.log(`! ${user} tidak dapat dikeluarkan dari grup platform-admin: ${stderr.trim()}`);
}

/**
 * @param {RemoveContext} ctx
 * @param {string} name
 * @param {{ purge: boolean }} opts
 */
async function removeUnlocked(ctx, name, opts) {
  const { paths, sys } = ctx;
  const app = appPaths(paths, name);
  await pruneAppDns(ctx, name, []);

  for (const worker of installedWorkers(paths, name)) {
    sys.run("systemctl", ["disable", "--now", "--quiet", workerUnit(name, worker)]);
    fs.rmSync(path.join(paths.systemdDir, `${workerUnit(name, worker)}.d`), { recursive: true, force: true });
  }
  sys.run("systemctl", ["disable", "--now", "--quiet", app.unit]);
  // Crontab dari Shiplite sebelum 0.4 (`crontab` di perintah sekali jalan) akan terus berjalan tanpa app-nya.
  fs.rmSync(path.join(paths.cronSpool, app.user), { force: true });
  // Begitu juga linger: `systemd --user` milik app, beserta proses di dalamnya, menyala lagi setiap boot.
  const linger = path.join(paths.lingerDir, app.user);
  if (fs.existsSync(linger)) {
    fs.rmSync(linger, { force: true });
    sys.run("loginctl", ["terminate-user", app.user]);
  }
  if (name === PANEL_NAME) leaveAdminGroup(sys, app.user);
  fs.rmSync(app.dropInDir, { recursive: true, force: true });
  must(sys.run, "systemctl", ["daemon-reload"]);
  fs.rmSync(app.site, { force: true });
  must(sys.run, "caddy", ["validate", "--config", paths.caddyfile, "--adapter", "caddyfile"]);
  must(sys.run, "systemctl", ["reload", "caddy"]);
  // Folder yang akan dihapus disingkirkan dulu; awalan "." tidak pernah dianggap app (NAME_RE).
  const aside = path.join(paths.apps, `.hapus-${name}-${crypto.randomBytes(4).toString("hex")}`);
  // Masih di dalam kunci authorized_keys: pendaftaran atau ganti key untuk nama ini menunggu sampai selesai.
  await updateAuthorizedKeys(ctx, (text) => withoutAppKey(text, name), {
    written: () => {
      // Registrasi dulu: yang sedang menunggu kunci app harus melihat app ini sudah tidak terdaftar.
      fs.rmSync(app.registration, { force: true });
      if (opts.purge) {
        fs.renameSync(app.dir, aside);
        sys.run("userdel", [app.user]);
      }
    },
  });
  // Menghapus data bisa lama, jadi dikerjakan sesudah kunci authorized_keys lepas.
  if (opts.purge) {
    try {
      fs.rmSync(aside, { recursive: true, force: true, maxRetries: 5 });
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error);
      sys.log(`! folder ${aside} tidak dapat dihapus (${reason}); hapus secara manual`);
    }
  }
  sys.log(`App "${name}" dihapus.`);
}

/**
 * Periksa isian deploy.json dengan parser dan pemeriksa bentrok yang dipakai deploy. Tidak melempar untuk isi yang salah.
 * @param {Context} ctx
 * @param {unknown} raw objek hasil parse JSON
 * @returns {{ problems: string[], port: number | null, runtime: { lang: string, version: string | null, installed: boolean } | null }}
 *   port: port app service (usulan kalau isiannya tidak menyebut); null = bukan service atau port tidak valid
 */
export function checkManifest(ctx, raw) {
  const { paths } = ctx;
  let value = raw;
  /** @type {number | null} */
  let port = null;
  if (typeof raw === "object" && raw !== null && !Array.isArray(raw)) {
    const draft = /** @type {Record<string, unknown>} */ (raw);
    if (["node", "python", "php", "binary"].some((type) => draft.type === type)) {
      let chosen = draft.port;
      if (chosen === undefined) {
        const own = typeof draft.name === "string" && isRegistered(paths, draft.name) ? appPort(paths, draft.name) : null;
        chosen = own ?? suggestPort(ctx);
      }
      value = { ...draft, port: chosen };
      if (isPort(chosen)) port = chosen;
    }
  }
  const panel =
    /** @type {{ name?: unknown } | null | undefined} */ (raw)?.name === PANEL_NAME
      ? [`name: "${PANEL_NAME}" dipakai panel Shiplite; pilih nama lain`]
      : [];
  let manifest;
  try {
    manifest = parseManifest(value);
  } catch (error) {
    // Selain ManifestError: nilai aneh yang tidak bisa dibaca parser (mis. objek di tempat teks).
    const problems = error instanceof ManifestError ? error.problems : ["deploy.json tidak dapat diperiksa"];
    return { problems: [...panel, ...problems], port, runtime: null };
  }
  const reserved = portClaims(paths, manifest.name).filter((c) => c.how === "dipesan" && c.port === port);
  const spec = runtimeOf(manifest);
  return {
    problems: [...panel, ...conflicts(manifest, activeManifestsOfOthers(paths, manifest.name)), ...reserved.map(claimText)],
    port,
    runtime: spec === null ? null : { ...spec, installed: installedFull(ctx, spec) !== null },
  };
}

/**
 * Alamat server untuk secret DEPLOY_HOST: IP di panel.json, kalau kosong IP publik yang terdeteksi.
 * @param {Context & { detectIp?: () => Promise<string>, fetch?: typeof fetch }} ctx
 * @returns {Promise<string | null>} null = tidak diketahui
 */
export async function deployHost(ctx) {
  try {
    const stored = readPanelState(ctx.paths)?.ip;
    if (stored) return stored;
  } catch {
    // panel.json rusak: pakai deteksi.
  }
  try {
    return await detectIp(ctx);
  } catch {
    return null;
  }
}

/**
 * SSH port of the server for the DEPLOY_PORT secret: configured (sshd or ssh.socket) and actually listened on.
 * `sshd -T` does not see ssh.socket on Ubuntu 24.04, so both are asked, as in setup/bootstrap.sh.
 * @param {System} sys
 * @returns {number} 22 when unknown
 */
export function sshPort(sys) {
  const ports = (/** @type {string} */ cmd, /** @type {string[]} */ args, /** @type {RegExp} */ pattern) =>
    [...sys.run(cmd, args).stdout.matchAll(pattern)].map((match) => Number(match[1]));
  const configured = [
    ...ports("sshd", ["-T"], /^port (\d+)$/gm),
    ...ports("systemctl", ["show", "-p", "Listen", "--value", "ssh.socket"], /:(\d+) \(Stream\)/g),
  ];
  const open = new Set(ports("ss", ["-H", "-ltnp"], /^LISTEN\s+\d+\s+\d+\s+(?!127\.|\[::1\])\S+:(\d+)\s.*"(?:sshd|systemd)"/gm));
  const listening = configured.filter((port) => open.has(port));
  const choices = listening.length > 0 ? listening : configured;
  return choices.length === 0 || choices.includes(22) ? 22 : Math.min(...choices);
}
