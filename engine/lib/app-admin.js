// @ts-check
// Daftar, ganti key, dan hapus app; pesanan port; periksa isian deploy.json. Mengembalikan data: pertanyaan dan teks
// terminal ada di cli.js. Private key hanya ada di nilai balik registerApp, tidak pernah dicatat di sini.
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { releaseApp } from "./databases.js";
import { APP_LOCK_WAIT_MS, withAppLock } from "./deploy.js";
import { pruneAppDns } from "./dns.js";
import { listeningPorts } from "./doctor.js";
import { DeployError } from "./errors.js";
import { authorizedKeyLine, generateAppKey, hostKeyValue, updateAuthorizedKeys, withKeysLock, withoutAppKey } from "./keys.js";
import { isService, ManifestError, NAME_RE, parseManifest, suffixProblems } from "./manifest.js";
import { detectIp, PANEL_NAME, readPanelState } from "./panel.js";
import { appPaths, appsByRepo, createAppAccount, isRegistered, listAppNames, originProblem, passOnSetup, readActiveManifest, readAppOrigin, readSetupRecord, reservedPort, unmaskUserManager } from "./registry.js";
import { runtimeOf } from "./runtime.js";
import { installedFull } from "./runtime-install.js";
import { syncSites } from "./sites.js";
import { manifestConflicts } from "./space-domains.js";
import { checkDiskQuota, remeasureDisk } from "./space-units.js";
import { appsHere, connectionSpace, inSpace, keepSpace, leftoverSpace, MAIN_SPACE, ownerOf, requireActive, requireSpace, spaceOf } from "./spaces.js";
import { must } from "./system.js";
import { installedWorkers, workerUnit } from "./workers.js";

/** @typedef {import("./system.js").PlatformPaths} PlatformPaths */
/** @typedef {import("./system.js").System} System */
/** @typedef {{ paths: PlatformPaths, sys: System }} Context */
/** @typedef {Context & { cloudflare?: (apiToken: string) => import("./cloudflare.js").CloudflareClient }} RemoveContext */
/** @typedef {{ port: number, app: string, how: "dipakai" | "dipesan" }} PortClaim */

const CALLER_WORKFLOW = new URL("../templates/caller-workflow.yml", import.meta.url);

/**
 * Teks untuk filter GitHub (`branches`, `paths`), di antara kutip tunggal YAML. Karakter pola di dalamnya di-escape supaya
 * dicocokkan apa adanya.
 * @param {string} text
 * @param {string} what sebutan di pesan galat, mis. "nama branch"
 * @returns {string} tanpa kutip di luarnya
 */
export function filterText(text, what) {
  // "${{" dibaca GitHub sebagai ekspresi di mana pun dalam workflow, juga di dalam kutipan.
  if (text === "" || text.includes("${{") || /[\p{Cc}\u2028\u2029]/u.test(text)) throw new DeployError(`${what} tidak valid`);
  return text.replace(/[*?+[!\\]/g, "\\$&").replaceAll("'", "''");
}

/**
 * Isi .github/workflows/deploy.yml untuk repositori yang branch utamanya `branch`.
 * @param {string} branch
 * @returns {string}
 */
export function callerWorkflow(branch) {
  const quoted = filterText(branch, "nama branch");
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

/** @param {PortClaim} claim @param {boolean} named may the reader know the other app? */
const claimText = (claim, named) => (named ? `port ${claim.port} sudah ${claim.how} aplikasi "${claim.app}"` : `port ${claim.port} sudah dipakai di server ini`);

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
 * A repository serves the apps of one space, and only one of them can use deploy.json; the others have files of their own
 * (separate). The caller holds the authorized_keys lock when it is going to write the result.
 * @param {PlatformPaths} paths
 * @param {string} name
 * @param {import("./registry.js").AppRepo} repo
 * @param {{ terminal?: boolean }} [opts] terminal: name the other app also when it is in another space than `paths`
 */
export function checkRepoFree(paths, name, repo, { terminal = false } = {}) {
  const space = isRegistered(paths, name) ? ownerOf(paths, name) : connectionSpace(paths);
  const others = (appsByRepo(paths).get(repo.id) ?? []).filter((app) => app !== name);
  const owner = others.find((app) => ownerOf(paths, app) !== space) ?? (repo.separate ? undefined : others.find((app) => !readAppOrigin(paths, app).repo?.separate));
  if (owner === undefined) return;
  const named = terminal || appsHere(paths).includes(owner);
  throw new DeployError(`repositori ${repo.fullName} sudah dipakai ${named ? `aplikasi "${owner}"` : "di server ini"}`);
}

/** The same for an app, a left folder and the panel: it says nothing about whose it is. */
const nameTaken = () => new DeployError("Nama ini sudah dipakai di server");

/**
 * The space that owns an app or the folder it left; null = the name is free. When that cannot be determined only main,
 * the terminal included, learns why: for another space the name is simply taken.
 * @param {PlatformPaths} paths
 * @param {string} name
 * @param {string} space the space that asks
 */
function nameOwner(paths, name, space) {
  try {
    return isRegistered(paths, name) ? spaceOf(paths, name) : leftoverSpace(paths, name);
  } catch (error) {
    throw space !== MAIN_SPACE && error instanceof DeployError ? nameTaken() : error;
  }
}

/**
 * Daftarkan app (atau ganti key deploy-nya). Semua pemeriksaan, akun, pesanan port, dan authorized_keys terjadi di
 * dalam kunci authorized_keys: dua pendaftaran tidak bisa mendapat port yang sama, dan app yang baru saja dihapus
 * tidak mendapat key lagi.
 * @param {Context} ctx
 * @param {string} name
 * @param {{ rotateKey?: boolean, port?: number, key?: boolean, origin?: Partial<import("./registry.js").AppOrigin>, space?: string }} opts
 *   port: reserved until the first deployment; key false: no deployment key (privateKey ""), github-setup creates it later;
 *   origin: the caller has verified its repo with GitHub. All three are for new apps only.
 *   space: owner of the new app, or the space the existing app must be in; not given = the terminal, in main.
 * @returns {Promise<{ name: string, privateKey: string, hostKey: string, addresses: string[], port: number | null }>}
 */
export async function registerApp(ctx, name, opts) {
  const { paths, sys } = ctx;
  if (!NAME_RE.test(name)) throw new DeployError("nama aplikasi: huruf kecil/angka/'-', diawali huruf, 2–31 karakter");
  const { origin = {}, space = MAIN_SPACE } = opts;
  const terminal = opts.space === undefined;
  if (name === PANEL_NAME && space !== MAIN_SPACE) throw nameTaken();
  const wasRegistered = isRegistered(paths, name);
  // Panel dipasang dari paket rilis, bukan dari GitHub: key deploy untuknya hanya menjadi jalan masuk tambahan.
  if (name === PANEL_NAME && (wasRegistered || opts.rotateKey)) {
    throw new DeployError(`"${PANEL_NAME}" tidak memakai kunci deployment; pasang atau perbarui dengan: sudo shiplite panel-deploy`);
  }
  const problem = originProblem(origin);
  if (problem !== null) throw new DeployError(problem);
  let privateKey = "";
  let hostKey = "";
  let created = false;
  /** @param {string} text */
  const change = (text) => {
    requireSpace(paths, space);
    const { paths: own } = inSpace(ctx, space);
    const exists = isRegistered(paths, name);
    const owner = nameOwner(paths, name, space);
    if (owner !== null && owner !== space) throw nameTaken();
    if (exists && !opts.rotateKey) {
      throw new DeployError(`aplikasi "${name}" sudah terdaftar. Buat kunci deployment baru: sudo shiplite register ${name} --rotate-key`);
    }
    if (!exists) {
      // Dihapus selagi menunggu kunci: jangan hidupkan lagi.
      if (wasRegistered) throw new DeployError(`aplikasi "${name}" belum terdaftar`);
      requireActive(paths, space);
      checkDiskQuota(ctx, space);
      if (opts.port !== undefined) {
        if (!isPort(opts.port)) throw new DeployError("port: bilangan bulat 1024–65535");
        const claim = portClaims(paths, name).find((c) => c.port === opts.port);
        if (claim) throw new DeployError(claimText(claim, terminal || appsHere(own).includes(claim.app)));
      }
      if (origin.repo) checkRepoFree(own, name, origin.repo, { terminal });
    }
    // Yang bisa gagal dikerjakan sebelum akun dibuat, supaya tidak tertinggal app tanpa key.
    hostKey = hostKeyValue(fs.readFileSync(paths.hostKey, "utf8"));
    let line = "";
    if (exists || opts.key !== false) {
      const key = generateAppKey(ctx, name);
      privateKey = key.privateKey;
      line = `${authorizedKeyLine(name, key.publicKey, paths.deploySsh)}\n`;
    }
    if (!exists) created = createAppAccount(ctx, name, { reservedPort: opts.port, origin, space: opts.space });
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
 * @returns {Promise<{ dnsLeft: boolean }>} dnsLeft: records of the app stay in Cloudflare, or may
 */
export async function removeApp(ctx, name, opts) {
  if (!isRegistered(ctx.paths, name)) throw new DeployError(`aplikasi "${name}" belum terdaftar`);
  return withAppLock(ctx, name, "remove", APP_LOCK_WAIT_MS, () => removeUnlocked(ctx, name, opts));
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

/** Folder yang akan dihapus disingkirkan dulu; awalan "." tidak pernah dianggap app (NAME_RE). @param {PlatformPaths} paths @param {string} name */
const asideDir = (paths, name) => path.join(paths.apps, `.hapus-${name}-${crypto.randomBytes(4).toString("hex")}`);

/**
 * Delete a folder set aside while its lock is held. The lock goes last: `periksa` names such a folder unless it is locked.
 * @param {string} aside
 * @param {string} lock name of the lock in it
 */
function deleteAside(aside, lock) {
  const options = { recursive: true, force: true, maxRetries: 5 };
  for (const entry of fs.readdirSync(aside)) if (entry !== lock) fs.rmSync(path.join(aside, entry), options);
  fs.rmSync(aside, options);
}

/**
 * Delete what is left of an app that is not registered any more: the folder of an app that was removed without its data,
 * or what a purge that stopped halfway did not reach. Does nothing when the name belongs to someone else by now.
 * @param {Context} ctx
 * @param {string} name
 * @param {string} space the owner of what may be deleted
 */
export async function purgeLeftover(ctx, name, space) {
  const { paths, sys } = ctx;
  const app = appPaths(paths, name);
  if (!NAME_RE.test(name) || name === PANEL_NAME) throw new DeployError(`nama aplikasi tidak valid: ${name}`);
  // Registering a name happens in this lock too.
  await withKeysLock(ctx, () => {
    if (isRegistered(paths, name)) return;
    const owner = leftoverSpace(paths, name);
    if (owner !== null && owner !== space) return;
    if (owner !== null) fs.renameSync(app.dir, asideDir(paths, name));
    if (sys.run("id", ["-u", app.user]).status === 0) must(sys.run, "userdel", [app.user]);
  });
  // A folder set aside is only ever there to be deleted.
  const own = new RegExp(`^\\.hapus-${name}-[0-9a-f]{8}$`);
  for (const entry of fs.readdirSync(paths.apps)) {
    if (own.test(entry)) fs.rmSync(path.join(paths.apps, entry), { recursive: true, force: true, maxRetries: 5 });
  }
}

/**
 * @param {RemoveContext} ctx
 * @param {string} name
 * @param {{ purge: boolean }} opts
 */
async function removeUnlocked(ctx, name, opts) {
  const { paths, sys } = ctx;
  const app = appPaths(paths, name);
  // For a purge too: it can stop after app.json is gone and before the folder is.
  const space = ownerOf(paths, name);
  // First, so that a list that cannot be read or written stops this before anything is gone.
  const kept = space === null ? [] : await releaseApp(inSpace(ctx, space), name);
  keepSpace(paths, name);
  let dnsLeft = false;
  if (space === null) sys.log(`! Record DNS ${name} tidak dibersihkan, karena ruang aplikasi ini tidak dapat ditentukan; hapus sendiri di Cloudflare`);
  else {
    const own = inSpace(ctx, space);
    dnsLeft = !(await pruneAppDns(own, name, null)) && fs.existsSync(own.paths.dnsConfig);
  }

  for (const worker of installedWorkers(paths, name)) {
    sys.run("systemctl", ["disable", "--now", "--quiet", workerUnit(name, worker)]);
    fs.rmSync(path.join(paths.systemdDir, `${workerUnit(name, worker)}.d`), { recursive: true, force: true });
  }
  sys.run("systemctl", ["disable", "--now", "--quiet", app.unit]);
  // Crontab dari Shiplite sebelum 0.4 (`crontab` di perintah sekali jalan) akan terus berjalan tanpa app-nya.
  fs.rmSync(path.join(paths.cronSpool, app.user), { force: true });
  // The mask of its user manager goes before userdel, so a later app that reuses the uid does not inherit it.
  unmaskUserManager(sys, app.user);
  // Begitu juga linger: `systemd --user` milik app, beserta proses di dalamnya, menyala lagi setiap boot.
  const linger = path.join(paths.lingerDir, app.user);
  if (fs.existsSync(linger)) {
    fs.rmSync(linger, { force: true });
    sys.run("loginctl", ["terminate-user", app.user]);
  }
  if (name === PANEL_NAME) leaveAdminGroup(sys, app.user);
  fs.rmSync(app.dropInDir, { recursive: true, force: true });
  must(sys.run, "systemctl", ["daemon-reload"]);
  await syncSites(ctx, name, "removed");
  const aside = asideDir(paths, name);
  const { repo } = readAppOrigin(paths, name);
  const setup = repo === null ? null : readSetupRecord(paths, name, repo.id);
  // Masih di dalam kunci authorized_keys: pendaftaran atau ganti key untuk nama ini menunggu sampai selesai.
  await updateAuthorizedKeys(ctx, (text) => withoutAppKey(text, name), {
    written: () => {
      // Registrasi dulu: yang sedang menunggu kunci app harus melihat app ini sudah tidak terdaftar.
      const registration = fs.readFileSync(app.registration);
      fs.rmSync(app.registration, { force: true });
      if (opts.purge) {
        try {
          fs.renameSync(app.dir, aside);
        } catch (error) {
          // Registered again, so the purge can be repeated.
          fs.writeFileSync(app.registration, registration);
          throw error;
        }
        sys.run("userdel", [app.user]);
      }
      if (repo !== null && setup !== null) passOnSetup(paths, repo, setup);
    },
  });
  // Menghapus data bisa lama, jadi dikerjakan sesudah kunci authorized_keys lepas.
  if (opts.purge) {
    try {
      deleteAside(aside, path.basename(app.lock));
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error);
      sys.log(`! folder ${aside} tidak dapat dihapus (${reason}); hapus secara manual`);
    }
  }
  sys.log(`Aplikasi "${name}" dihapus.`);
  for (const database of kept) sys.log(`Database "${database}" tidak ikut dihapus. Jika tidak diperlukan lagi, hapus di halaman Database.`);
  // A new app in this space is refused by the last measurement.
  if (space !== null) await remeasureDisk(ctx, space);
  return { dnsLeft };
}

/**
 * Periksa isian deploy.json dengan parser dan pemeriksa bentrok yang dipakai deploy. Tidak melempar untuk isi yang salah.
 * The app is, or will be, in the space whose connections ctx.paths has.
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
  /** @type {string[]} */
  let taken;
  try {
    const reserved = portClaims(paths, manifest.name).filter((c) => c.how === "dipesan" && c.port === port);
    taken = [...suffixProblems(manifest.domains), ...manifestConflicts(paths, manifest), ...reserved.map((c) => claimText(c, appsHere(paths).includes(c.app)))];
  } catch (error) {
    if (!(error instanceof DeployError)) throw error;
    taken = ["Bentrok dengan aplikasi lain tidak dapat diperiksa; hubungi pengelola server"];
  }
  const spec = runtimeOf(manifest);
  return {
    problems: [...panel, ...taken],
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
