// @ts-check
// Semua efek samping (perintah, HTTP, waktu, log) lewat objek System, supaya test bisa
// menggantinya tanpa menyentuh systemd/Caddy sungguhan.
import { spawnSync } from "node:child_process";
import path from "node:path";

/** @typedef {{ status: number, stdout: string, stderr: string }} RunResult */
/** @typedef {(cmd: string, args: string[], opts?: { input?: string }) => RunResult} Run */

/**
 * @typedef {object} System
 * @property {Run} run
 * @property {(url: string, timeoutMs: number) => Promise<number>} httpStatus 0 kalau gagal terhubung
 * @property {(ms: number) => Promise<void>} sleep
 * @property {() => Date} now
 * @property {(message: string) => void} log
 */

/** @type {Run} */
export function realRun(cmd, args, opts = {}) {
  const result = spawnSync(cmd, args, {
    encoding: "utf8",
    input: opts.input,
    maxBuffer: 16 * 1024 * 1024,
  });
  if (result.error) return { status: 127, stdout: "", stderr: result.error.message };
  return { status: result.status ?? 1, stdout: result.stdout ?? "", stderr: result.stderr ?? "" };
}

/** @returns {System} */
export function realSystem() {
  return {
    run: realRun,
    httpStatus: async (url, timeoutMs) => {
      try {
        const res = await fetch(url, { signal: AbortSignal.timeout(timeoutMs), redirect: "manual" });
        await res.body?.cancel();
        return res.status;
      } catch {
        return 0;
      }
    },
    sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
    now: () => new Date(),
    log: (message) => console.log(message),
  };
}

/**
 * Jalankan perintah; lempar error kalau gagal.
 * @param {Run} run
 * @param {string} cmd
 * @param {string[]} args
 * @param {{ input?: string }} [opts]
 */
export function must(run, cmd, args, opts) {
  const result = run(cmd, args, opts);
  if (result.status !== 0) {
    const detail = (result.stderr || result.stdout).trim().slice(-800);
    throw new Error(`${cmd} ${args.join(" ")} gagal (kode ${result.status})${detail ? `:\n${detail}` : ""}`);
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
    deployAuthorizedKeys: at("home", "deploy", ".ssh", "authorized_keys"),
    hostKey: at("etc", "ssh", "ssh_host_ed25519_key.pub"),
    backupConfig: at("etc", "shiplite", "backup.json"),
    dnsConfig: at("etc", "shiplite", "dns.json"),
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
    backupTmp: at("var", "tmp", "shiplite-backup"),
    nodeBin: "/usr/bin/node",
    /** Dari paket cloudflared; dipakai tunnel panel (lib/tunnel.js). */
    cloudflaredBin: at("usr", "bin", "cloudflared"),
    /** + versi dari deploy.json, mis. /usr/bin/python3.12 (paket python3 Ubuntu). */
    pythonPrefix: "/usr/bin/python",
    /** Perintah paksa key deploy di authorized_keys; meneruskan ke deployBin lewat sudo. */
    deploySsh: "/usr/local/bin/shiplite-deploy-ssh",
    /** Satu-satunya perintah yang boleh dijalankan user deploy lewat sudo (sudoers). */
    deployBin: "/usr/local/bin/shiplite-deploy",
    /** Socket agent untuk panel (shiplite-agent.socket). */
    agentSocket: "/run/shiplite/agent.sock",
    /** Folder milik platform di dalam tiap release app (relatif; config yang dibuat saat deploy). */
    platformDir: ".shiplite",
  };
}

/** @typedef {ReturnType<typeof platformPaths>} PlatformPaths */
