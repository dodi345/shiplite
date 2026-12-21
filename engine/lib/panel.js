// @ts-check
// `sudo shiplite panel-deploy`: pasang panel dari bundle di paket rilis (tanpa GitHub, tanpa build di server).
import fs from "node:fs";
import path from "node:path";
import { DeployError, deploy, SHA_RE } from "./deploy.js";
import { DOMAIN_RE } from "./manifest.js";
import { appPaths, isRegistered } from "./registry.js";
import { must } from "./system.js";

/** @typedef {import("./system.js").System} System */
/** @typedef {import("./system.js").PlatformPaths} PlatformPaths */

export const PANEL_NAME = "panel";
const HINT_DOMAIN = "sudo shiplite panel-deploy --domain <domain-panel>";

/**
 * Domain panel tersimpan, atau null kalau belum pernah dipasang.
 * @param {PlatformPaths} paths
 * @returns {string | null}
 */
export function readPanelDomain(paths) {
  let raw;
  try {
    raw = fs.readFileSync(paths.panelConfig, "utf8");
  } catch (error) {
    if (/** @type {NodeJS.ErrnoException} */ (error).code === "ENOENT") return null;
    throw error;
  }
  try {
    const domain = JSON.parse(raw)?.domain;
    if (typeof domain === "string" && DOMAIN_RE.test(domain)) return domain;
  } catch {
    // jatuh ke pesan di bawah
  }
  throw new DeployError(`${paths.panelConfig} rusak; pasang ulang: ${HINT_DOMAIN}`);
}

/**
 * @param {PlatformPaths} paths
 * @param {string} domain
 */
function writePanelDomain(paths, domain) {
  fs.mkdirSync(path.dirname(paths.panelConfig), { recursive: true, mode: 0o700 });
  const tmp = `${paths.panelConfig}.tmp`;
  fs.writeFileSync(tmp, `${JSON.stringify({ domain }, null, 2)}\n`, { mode: 0o600 });
  fs.chmodSync(tmp, 0o600);
  fs.renameSync(tmp, paths.panelConfig);
}

/**
 * Template deploy.json dari bundle + isi paket yang harus ada.
 * @param {PlatformPaths} paths
 * @returns {{ template: Record<string, unknown>, entries: string[] }}
 */
function readBundle(paths) {
  const templateFile = path.join(paths.panelBundle, "deploy.template.json");
  if (!fs.existsSync(templateFile)) {
    throw new DeployError(`paket panel tidak ditemukan di ${paths.panelBundle}; jalankan installer: sudo bash shiplite-install.sh install`);
  }
  /** @type {Record<string, unknown>} */
  let template;
  try {
    template = JSON.parse(fs.readFileSync(templateFile, "utf8"));
  } catch {
    throw new DeployError(`${templateFile} rusak; pasang ulang paket Shiplite`);
  }
  const entries = Array.isArray(template.package) ? template.package.filter((e) => typeof e === "string") : [];
  if (entries.length === 0) throw new DeployError(`${templateFile}: "package" kosong; pasang ulang paket Shiplite`);
  for (const entry of entries) {
    if (!fs.existsSync(path.join(paths.panelBundle, entry))) {
      throw new DeployError(`paket panel tidak lengkap: ${entry} tidak ada di ${paths.panelBundle}; pasang ulang paket Shiplite`);
    }
  }
  return { template, entries };
}

/** @param {PlatformPaths} paths */
function readCommit(paths) {
  let commit = "";
  try {
    commit = fs.readFileSync(paths.commitFile, "utf8").trim();
  } catch (error) {
    if (/** @type {NodeJS.ErrnoException} */ (error).code !== "ENOENT") throw error;
  }
  if (!SHA_RE.test(commit)) {
    throw new DeployError(`${paths.commitFile} tidak ada atau bukan sha commit; panel hanya bisa dipasang dari paket rilis`);
  }
  return commit;
}

/**
 * Deploy panel dari bundle paket rilis. Panel harus sudah terdaftar (sudo shiplite register panel) dan .env-nya terisi.
 * Domain dari `opts.domain` menggantikan yang tersimpan; disimpan hanya setelah deploy berhasil.
 * @param {{ paths: PlatformPaths, sys: System }} ctx
 * @param {{ domain?: string }} opts
 */
export async function panelDeploy(ctx, opts) {
  const { paths, sys } = ctx;
  if (opts.domain !== undefined && !DOMAIN_RE.test(opts.domain)) {
    throw new DeployError(`domain "${opts.domain}" bukan nama domain yang valid (huruf kecil, mis. panel.contoh.com)`);
  }
  if (!isRegistered(paths, PANEL_NAME)) {
    throw new DeployError(
      `app "${PANEL_NAME}" belum terdaftar. Daftarkan dulu:\n  sudo shiplite register ${PANEL_NAME}\n  sudo shiplite agent-access ${PANEL_NAME}\nisi .env-nya (sudo shiplite env ${PANEL_NAME}), lalu: ${HINT_DOMAIN}`,
    );
  }
  const domain = opts.domain ?? readPanelDomain(paths);
  if (domain === null) throw new DeployError(`domain panel belum diketahui. Jalankan: ${HINT_DOMAIN}`);
  const { template, entries } = readBundle(paths);
  const sha = readCommit(paths);

  const app = appPaths(paths, PANEL_NAME);
  const work = path.join(app.dir, `.panel-deploy-${process.pid}`);
  const archive = `${work}.tgz`;
  try {
    fs.rmSync(work, { recursive: true, force: true });
    fs.mkdirSync(work, { mode: 0o700 });
    fs.writeFileSync(path.join(work, "deploy.json"), `${JSON.stringify({ ...template, domains: [domain] }, null, 2)}\n`);
    // deploy.json dari folder kerja, isi paket langsung dari bundle (node_modules tidak disalin dulu).
    must(sys.run, "tar", ["-czf", archive, "-C", work, "deploy.json", "-C", paths.panelBundle, ...entries]);
    await deploy({ paths, sys, name: PANEL_NAME, sha, archive });
  } finally {
    fs.rmSync(work, { recursive: true, force: true });
    fs.rmSync(archive, { force: true });
  }
  writePanelDomain(paths, domain);
  sys.log(`Panel aktif di https://${domain}`);
}
