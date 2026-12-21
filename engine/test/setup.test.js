// @ts-check
// Pustaka setup bash (setup/lib/choices.sh, setup/lib/ui.sh): dijalankan lewat `bash -c`, tanpa TTY, NO_COLOR=1.
// setup/bootstrap.sh dan setup/install.sh: hanya SP_DRY_RUN=1 (tanpa root, tanpa mengubah sistem).
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, before, describe, it } from "node:test";
import { spawn, spawnSync } from "node:child_process";
import { pathToFileURL } from "node:url";
import { authorizedKeyLine } from "../lib/keys.js";
import { platformPaths } from "../lib/system.js";

const LIB = path.resolve(import.meta.dirname, "../setup/lib");
/** @type {string} */
let tmp;

before(() => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), "sp-setup-test-"));
});
after(() => fs.rmSync(tmp, { recursive: true, force: true }));

/**
 * @param {string} script
 * @param {Record<string, string>} [env]
 * @param {string} [input] stdin
 */
function sh(script, env = {}, input = "") {
  const r = spawnSync("bash", ["-c", `set -uo pipefail; source "${LIB}/choices.sh"; source "${LIB}/ui.sh"; ${script}`], {
    env: { PATH: process.env.PATH ?? "", NO_COLOR: "1", SP_LOG: path.join(tmp, "setup.log"), ...env },
    encoding: "utf8",
    input,
  });
  return { code: r.status, out: r.stdout, err: r.stderr };
}

/**
 * @param {string} name
 * @param {string} content
 */
function fixture(name, content) {
  const file = path.join(tmp, name);
  fs.writeFileSync(file, content);
  return file;
}

const UBUNTU = 'ID=ubuntu\nVERSION_ID="24.04"\nPRETTY_NAME="Ubuntu 24.04.1 LTS"\n';
const MEM960 = "MemTotal:         983040 kB\nMemFree: 1 kB\n";

describe("choices.sh: sistem", () => {
  it("deteksi sistem: Ubuntu 24.04, 1 CPU, MemTotal 983040 kB → 960 MB, label 1 GB, saran swap 1G", () => {
    const r = sh(
      'sp_detect_system; echo "$SYS_OS_ID|$SYS_OS_VERSION|$SYS_OS_PRETTY|$SYS_ARCH|$SYS_CPUS|$SYS_RAM_MB"; sp_ram_label "$SYS_RAM_MB"; sp_swap_suggestion "$SYS_RAM_MB"; sp_check_supported; echo "ok=$?"',
      {
        SP_OS_RELEASE: fixture("os-ok", UBUNTU),
        SP_MEMINFO: fixture("mem-960", MEM960),
        SP_ARCH: "x86_64",
        SP_NPROC: "1",
      },
    );
    assert.equal(r.out, "ubuntu|24.04|Ubuntu 24.04.1 LTS|x86_64|1|960\n1 GB\n1G\nok=0\n");
  });

  it("saran swap mengikuti SwapFaq", () => {
    const cases = { 960: "1G", 2000: "1G", 3000: "2G", 3900: "2G", 7900: "3G", 16000: "4G" };
    for (const [mb, want] of Object.entries(cases)) {
      assert.equal(sh(`sp_swap_suggestion ${mb}`).out.trim(), want, `${mb} MB`);
    }
    assert.equal(sh("sp_ram_label 460").out.trim(), "460 MB");
    assert.equal(sh("sp_ram_label 1500").out.trim(), "1.5 GB");
    assert.equal(sh("sp_ram_label 1990").out.trim(), "2 GB");
    assert.equal(sh("sp_ram_label 960").out.trim(), "1 GB");
  });

  it("bukan Ubuntu 24.04 x86_64 ditolak dengan pesan", () => {
    const cases = [
      ['ID=debian\nVERSION_ID="12"\nPRETTY_NAME="Debian GNU/Linux 12"\n', "x86_64", "Debian GNU/Linux 12 x86_64"],
      ['ID=ubuntu\nVERSION_ID="22.04"\nPRETTY_NAME="Ubuntu 22.04.5 LTS"\n', "x86_64", "Ubuntu 22.04.5 LTS x86_64"],
      [UBUNTU, "aarch64", "Ubuntu 24.04.1 LTS aarch64"],
    ];
    for (const [osr, arch, label] of cases) {
      const r = sh("sp_detect_system; sp_check_supported", {
        SP_OS_RELEASE: fixture("os-x", osr),
        SP_MEMINFO: fixture("mem-960", MEM960),
        SP_ARCH: arch,
        SP_NPROC: "1",
      });
      assert.equal(r.code, 1, label);
      assert.equal(r.err.trim(), `Shiplite hanya untuk Ubuntu 24.04 x86_64; server ini ${label}`);
    }
  });
});

describe("choices.sh: katalog dan opsi", () => {
  it("katalog dibaca bash sama dengan JS", () => {
    assert.equal(sh("sp_runtime_versions node").out.trim(), "22 24");
    assert.equal(sh("sp_runtime_default node").out.trim(), "24");
    assert.equal(sh("sp_runtime_versions php").out.trim(), "8.6");
    assert.equal(sh("sp_runtime_versions python").out.trim(), "3.12 3.13");
    assert.equal(sh("sp_runtime_versions go").out, "");
    const cat = fixture("cat", "# komentar\n\nnode 20  22\n  go -\n");
    assert.equal(sh("sp_runtime_versions node", { SP_CATALOG: cat }).out.trim(), "20 22");
    assert.equal(sh("sp_parse_args --runtime go; echo $OPT_RUNTIME", { SP_CATALOG: cat }).out.trim(), "go");
  });

  it("katalog fixture: bash sama dengan readCatalog JS (komentar, kosong, '-', baris ganda)", async () => {
    const text = "# komentar\nnode 20 22\n\n  php 8.6\ngo -\nnode 22 24\n   # lagi\npython 3.12 3.13\n";
    const copy = path.join(tmp, "libcopy");
    fs.cpSync(path.resolve(import.meta.dirname, "../lib"), copy, { recursive: true });
    fs.writeFileSync(path.join(copy, "runtimes.txt"), text);
    const mod = await import(pathToFileURL(path.join(copy, "runtime.js")).href);
    const js = mod.readCatalog();
    assert.deepEqual(Object.keys(js).sort(), ["go", "node", "php", "python"]);
    const cat = fixture("cat-dup", text);
    for (const [lang, versions] of Object.entries(js)) {
      assert.equal(sh(`sp_runtime_versions ${lang}`, { SP_CATALOG: cat }).out.trim(), versions.join(" "), lang);
    }
    assert.equal(sh("sp_runtime_versions node", { SP_CATALOG: cat }).out.trim(), "22 24");
  });

  it("opsi salah ditolak dengan exit 2", () => {
    const bad = [
      ["--swap", "2T"],
      ["--ssh-password", "maybe"],
      ["--runtime", "ruby:3"],
      ["--runtime", "php:7.4"],
      ["--runtime", "go:1.23"],
      ["--runtime", "node"],
      ["--user", "deploy"],
      ["--user", "app-x"],
      ["--user", "Bob"],
      ["--timezone", "Asia/Jakarta; rm"],
      ["--firewall", "ya"],
    ];
    for (const [flag, value] of bad) {
      const r = sh(`sp_parse_args ${flag} '${value}'`);
      assert.equal(r.code, 2, `${flag} ${value}`);
      assert.match(r.err, new RegExp(`opsi tidak valid: ${flag} ${value.replace(/[.+?;]/g, "\\$&")}`));
    }
    assert.equal(sh("sp_parse_args --swap 2T").err.trim(), "opsi tidak valid: --swap 2T (mis. 2G, 512M, atau none)");
    const unknown = sh("sp_parse_args --bogus");
    assert.equal(unknown.code, 2);
    assert.match(unknown.err, /opsi tidak dikenal: --bogus/);
  });

  it("opsi benar diterima", () => {
    const r = sh(
      'sp_parse_args --user budi --runtime node:22,php:8.6,go --swap 512M --ssh-password no --firewall yes --fail2ban no --auto-updates yes --timezone keep --yes; echo "$OPT_USER|$OPT_RUNTIME|$OPT_SWAP|$OPT_SSH_PASSWORD|$OPT_FIREWALL|$OPT_FAIL2BAN|$OPT_AUTO_UPDATES|$OPT_TIMEZONE|$OPT_YES"',
    );
    assert.equal(r.code, 0);
    assert.equal(r.out.trim(), "budi|node:22,php:8.6,go|512M|no|yes|no|yes|keep|1");
    assert.equal(sh("sp_parse_args --runtime none --swap none --timezone Asia/Jakarta; echo $OPT_RUNTIME $OPT_SWAP $OPT_TIMEZONE").out.trim(), "none none Asia/Jakarta");
  });
});

describe("choices.sh: default dan simpan pilihan", () => {
  const base = { SP_OS_RELEASE: "", SP_MEMINFO: "" };

  it("default: bawaan, lalu bootstrap.conf, lalu opsi", () => {
    const env = { ...base, SP_MEMINFO: fixture("mem-960", MEM960) };
    const show = 'echo "$CH_RUNTIME|$CH_SWAP|$CH_SSH_PASSWORD|$CH_FIREWALL|$CH_FAIL2BAN|$CH_AUTO_UPDATES|$CH_TIMEZONE"';
    const none = path.join(tmp, "tidak-ada.conf");
    assert.equal(
      sh(`sp_detect_system; sp_load_defaults; ${show}`, { ...env, SP_BOOTSTRAP_CONF: none }).out.trim(),
      "node:24,python:3.12|1G|yes|yes|yes|yes|Asia/Jakarta",
    );
    const conf = fixture("b.conf", "CH_RUNTIME=php:8.6\nCH_SWAP=2G\nCH_FIREWALL=no\n");
    assert.equal(
      sh(`sp_detect_system; sp_load_defaults; ${show}`, { ...env, SP_BOOTSTRAP_CONF: conf }).out.trim(),
      "php:8.6|2G|yes|no|yes|yes|Asia/Jakarta",
    );
    assert.equal(
      sh(`sp_detect_system; sp_parse_args --swap none --runtime go; sp_load_defaults; ${show}`, { ...env, SP_BOOTSTRAP_CONF: conf }).out.trim(),
      "go|none|yes|no|yes|yes|Asia/Jakarta",
    );
  });

  it("simpan pilihan: mode 600, dibaca lagi sama; baris aneh di file diabaikan", () => {
    const out = path.join(tmp, "saved.conf");
    fs.rmSync(out, { force: true });
    const env = { ...base, SP_MEMINFO: fixture("mem-960", MEM960), SP_BOOTSTRAP_CONF: path.join(tmp, "tidak-ada.conf") };
    const r = sh(`sp_detect_system; sp_parse_args --runtime node:22,go --swap 512M --timezone keep; sp_load_defaults; sp_save_choices '${out}'`, env);
    assert.equal(r.code, 0, r.err);
    assert.equal((fs.statSync(out).mode & 0o777).toString(8), "600");
    const text = fs.readFileSync(out, "utf8");
    assert.match(text, /^CH_RUNTIME=node:22,go$/m);
    assert.match(text, /^CH_SWAP=512M$/m);

    const marker = path.join(tmp, "dieksekusi");
    fs.appendFileSync(out, `CH_SWAP=$(touch ${marker})\nCH_FIREWALL=\`touch ${marker}\`\nCH_BOGUS=x\nsampah\n`);
    const again = sh(`sp_detect_system; sp_load_defaults; echo "$CH_RUNTIME|$CH_SWAP|$CH_TIMEZONE|$CH_FIREWALL"`, {
      ...env,
      SP_BOOTSTRAP_CONF: out,
    });
    assert.equal(again.out.trim(), "node:22,go|512M|keep|yes");
    assert.equal(fs.existsSync(marker), false);
  });
});

describe("choices.sh: port dan preflight", () => {
  it("konflik port: nginx di :80 terdeteksi, caddy tidak", () => {
    const ss = [
      'LISTEN 0 511 0.0.0.0:80 0.0.0.0:* users:(("nginx",pid=812,fd=6),("nginx",pid=811,fd=6))',
      'LISTEN 0 4096 *:443 *:* users:(("caddy",pid=900,fd=7))',
      'LISTEN 0 128 0.0.0.0:22 0.0.0.0:* users:(("sshd",pid=1,fd=3))',
      'LISTEN 0 511 [::]:80 [::]:* users:(("nginx",pid=812,fd=7))',
    ].join("\n");
    assert.equal(sh("sp_port_conflicts", {}, ss + "\n").out.trim(), "nginx");
    assert.equal(sh("sp_port_conflicts", {}, 'LISTEN 0 4096 *:443 *:* users:(("caddy",pid=9,fd=7))\n').out.trim(), "");
  });

  it("preflight: tanpa terminal dan tanpa password → berhenti; ssh-password no tanpa key → berhenti", () => {
    const pf = (/** @type {string} */ args) => sh(`sp_preflight ${args}`);
    const a = pf("budi 0 NP 1 yes");
    assert.equal(a.code, 1);
    assert.match(a.out, /user budi belum punya password: buat user dan passwordnya dulu, atau jalankan dari terminal/);
    assert.equal(pf("budi 0 none 1 yes").code, 1);
    assert.equal(pf("budi 0 P 1 yes").code, 0);
    assert.equal(pf("budi 1 NP 1 yes").code, 0);
    const b = pf("budi 1 P 0 no");
    assert.equal(b.code, 1);
    assert.match(b.out, /--ssh-password no butuh key SSH: tidak ada key di \/root\/\.ssh\/authorized_keys atau milik budi; tambahkan key dulu supaya tidak terkunci/);
    assert.equal(pf("budi 1 P 2 no").code, 0);
  });

  it("hitung key unik dari sumber", () => {
    const k1 = fixture("k1", "ssh-ed25519 AAAA one\nssh-ed25519 BBBB two\n\n# x\n");
    const k2 = fixture("k2", "ssh-ed25519 AAAA one\n");
    assert.equal(sh("sp_count_keys tidakadauser", { SP_KEY_SOURCES: `${k1} ${k2} ${path.join(tmp, "nope")}` }).out.trim(), "2");
    assert.equal(sh("sp_count_keys tidakadauser", { SP_KEY_SOURCES: path.join(tmp, "nope") }).out.trim(), "0");
  });

  it("hitung key: key command= (cloud-init root) tidak dihitung, sama dengan yang disalin (sp_usable_keys)", () => {
    const cloud = fixture(
      "k-cloud",
      'no-port-forwarding,command="echo \'Please login as the user \\"ubuntu\\" rather than root.\';sleep 10" ssh-ed25519 AAAAcloud cloud\n',
    );
    const mixed = fixture("k-mixed", 'command="echo x" ssh-rsa AAAAforced f\nssh-ed25519 AAAAok laptop\n');
    assert.equal(sh("sp_count_keys tidakadauser", { SP_KEY_SOURCES: cloud }).out.trim(), "0");
    assert.equal(sh("sp_count_keys tidakadauser", { SP_KEY_SOURCES: `${cloud} ${mixed}` }).out.trim(), "1");
    assert.equal(sh(`sp_usable_keys "${cloud}" "${mixed}"`).out, "ssh-ed25519 AAAAok laptop\n");
  });

  it("ringkasan runtime", () => {
    assert.equal(sh("sp_runtime_summary php:8.6").out.trim(), "PHP 8.6");
    assert.equal(sh("sp_runtime_summary node:24,python:3.12").out.trim(), "Node 24 · Python 3.12");
    assert.equal(sh("sp_runtime_summary node:22,go").out.trim(), "Node 22 · Go");
    assert.equal(sh("sp_runtime_summary none").out.trim(), "tidak ada");
  });
});

describe("ui.sh", () => {
  it("ui_init: tanpa TTY tidak fancy; log 600 dalam folder 700", () => {
    const log = path.join(tmp, "logdir", "setup.log");
    const r = sh("ui_init; echo fancy=$UI_FANCY; echo $UI_LOG", { SP_LOG: log });
    assert.equal(r.out, `fancy=0\n${log}\n`);
    assert.equal((fs.statSync(log).mode & 0o777).toString(8), "600");
    assert.equal((fs.statSync(path.dirname(log)).mode & 0o777).toString(8), "700");
  });

  it("ui_step plain: sukses ok, output masuk log; gagal tampilkan 20 baris terakhir dan kode", () => {
    const log = path.join(tmp, "step.log");
    fs.rmSync(log, { force: true });
    const ok = sh("ui_init; ui_step 'Pasang paket' -- bash -c 'echo rahasia; echo \"! awas\"'", { SP_LOG: log });
    assert.equal(ok.code, 0);
    assert.match(ok.out, /==> Pasang paket\n {3}ok \(\d+s\)\n/);
    assert.match(ok.out, /! awas/);
    assert.ok(!ok.out.includes("rahasia"));
    assert.match(fs.readFileSync(log, "utf8"), /rahasia/);

    const bad = sh("ui_init; ui_step 'Gagal dulu' -- bash -c 'for i in $(seq 1 30); do echo baris$i; done; exit 7'", { SP_LOG: log });
    assert.equal(bad.code, 7);
    assert.match(bad.out, /==> Gagal dulu\n {3}GAGAL \(kode 7\)\n/);
    assert.ok(bad.out.includes("baris30") && bad.out.includes("baris11"));
    assert.ok(!bad.out.includes("baris10\n"));
    assert.ok(bad.out.includes(`Log lengkap: ${log}`));
  });

  it("ui_step: fungsi CMD berhenti di perintah gagal pertama (set -e) di mode plain", () => {
    const log = path.join(tmp, "fn.log");
    fs.rmSync(log, { force: true });
    const r = sh("f() { set -e; echo mulai; false; echo sesudah; }; ui_init; ui_step 'Fungsi' -- f; echo \"rc=$?\"", { SP_LOG: log });
    assert.match(r.out, /GAGAL \(kode 1\)/);
    assert.match(r.out, /rc=1/);
    assert.ok(!fs.readFileSync(log, "utf8").includes("sesudah"));
  });

  it("ui_step: TERM mematikan CMD yang sedang jalan", async () => {
    const pidFile = path.join(tmp, "child.pid");
    fs.rmSync(pidFile, { force: true });
    const script = `source "${LIB}/choices.sh"; source "${LIB}/ui.sh"; ui_init; ui_step 'Lama' -- bash -c 'echo $$ > "${pidFile}"; exec sleep 30'`;
    const child = spawn("bash", ["-c", script], { env: { PATH: process.env.PATH ?? "", NO_COLOR: "1", SP_LOG: path.join(tmp, "term.log") } });
    for (let i = 0; i < 100 && !fs.existsSync(pidFile); i++) await new Promise((r) => setTimeout(r, 50));
    const sleepPid = Number(fs.readFileSync(pidFile, "utf8").trim());
    assert.ok(sleepPid > 0);
    const code = await new Promise((resolve) => {
      child.on("close", resolve);
      child.kill("SIGTERM");
    });
    assert.equal(code, 143);
    await new Promise((r) => setTimeout(r, 100));
    assert.throws(() => process.kill(sleepPid, 0));
  });

  it("ui_step: TERM juga mematikan anak dari fungsi CMD (bukan exec)", async () => {
    const pidFile = path.join(tmp, "fn-child.pid");
    fs.rmSync(pidFile, { force: true });
    const script = `f() { sleep 30 & echo $! > "${pidFile}"; wait; sleep 30; }; source "${LIB}/choices.sh"; source "${LIB}/ui.sh"; ui_init; ui_step 'Fungsi' -- f`;
    const child = spawn("bash", ["-c", script], { env: { PATH: process.env.PATH ?? "", NO_COLOR: "1", SP_LOG: path.join(tmp, "fn-term.log") } });
    for (let i = 0; i < 100 && !fs.existsSync(pidFile); i++) await new Promise((r) => setTimeout(r, 50));
    const sleepPid = Number(fs.readFileSync(pidFile, "utf8").trim());
    assert.ok(sleepPid > 0);
    const code = await new Promise((resolve) => {
      child.on("close", resolve);
      child.kill("SIGTERM");
    });
    assert.equal(code, 143);
    await new Promise((r) => setTimeout(r, 200));
    let alive = true;
    try {
      process.kill(sleepPid, 0);
    } catch {
      alive = false;
    }
    if (alive) process.kill(sleepPid, "SIGKILL");
    assert.equal(alive, false, "anak fungsi CMD masih jalan");
  });

  it("mode plain tidak pernah mengeluarkan kode escape ANSI", () => {
    const r = sh(
      "ui_init; ui_header Judul Sub; ui_rule Bagian; ui_kv Sistem Ubuntu; ui_step Ok -- true; ui_step Gagal -- bash -c 'echo x; echo \"! w\"; exit 3'; ui_done \"$(date +%s)\" 'sudo shiplite list'",
    );
    assert.ok(r.out.includes("Judul") && r.out.includes("GAGAL") && r.out.includes("Selesai"));
    assert.ok(!r.out.includes("\x1b"));
  });

  it("ui__apply_key: pindah, pilih, berputar di ujung", () => {
    const r = sh(
      [
        "UI_CURSOR=0; UI_ON=(0 0 0); UI_DONE=0",
        "ui__apply_key multi 3 up; echo $UI_CURSOR",
        "ui__apply_key multi 3 down; echo $UI_CURSOR",
        "ui__apply_key multi 3 space; echo ${UI_ON[*]}",
        "ui__apply_key multi 3 space; echo ${UI_ON[*]}",
        "ui__apply_key single 3 down; ui__apply_key single 3 space; echo ${UI_ON[*]}",
        "ui__apply_key single 3 enter; echo $UI_DONE",
      ].join("\n"),
    );
    assert.equal(r.out, "2\n0\n1 0 0\n0 0 0\n0 1 0\n1\n");
  });

  it("ui_duration, ui_kv, ui_done", () => {
    assert.equal(sh("ui_duration 42; ui_duration 192; ui_duration 60").out, "42s\n3m 12s\n1m 0s\n");
    assert.equal(sh("ui_kv Sistem 'Ubuntu 24.04'").out, "Sistem       Ubuntu 24.04\n");
    const d = sh('ui_done "$(( $(date +%s) - 65 ))" "sudo shiplite list" "buka panel"');
    assert.match(d.out, /Selesai dalam 1m [56]s/);
    assert.match(d.out, /Langkah berikutnya/);
    assert.match(d.out, /sudo shiplite list/);
  });

  it("ui_confirm dan ui_input membaca stdin", () => {
    assert.match(sh("ui_confirm 'Lanjut?'; echo $?", {}, "\n").out, /0\n$/);
    assert.match(sh("ui_confirm 'Lanjut?'; echo $?", {}, "n\n").out, /1\n$/);
    const r = sh("ui_input V 'Nama' budi '^[a-z]+$' 'huruf kecil'; echo \"V=$V\"", {}, "BAD1\nani\n");
    assert.match(r.out, /V=ani/);
    assert.equal(sh("ui_input V 'Nama' budi '^[a-z]+$' 'huruf kecil'; echo \"V=$V\"", {}, "\n").out.includes("V=budi"), true);
  });
});

// ---------------------------------------------------------------- bootstrap.sh dan install.sh (SP_DRY_RUN=1)
// Dry-run tidak mengubah sistem dan tidak butuh root: hanya menampilkan ringkasan dan rencana langkah.

const SETUP = path.resolve(import.meta.dirname, "../setup");

/**
 * Jalankan setup/<script> dengan SP_DRY_RUN=1, stdin /dev/null (tanpa terminal).
 * @param {string} script
 * @param {string[]} args
 * @param {Record<string, string>} env
 */
function dryRun(script, args, env) {
  const started = Date.now();
  const r = spawnSync("bash", [path.join(SETUP, script), ...args], {
    env: { PATH: process.env.PATH ?? "", SP_DRY_RUN: "1", ...env },
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
    timeout: 10000,
  });
  return { code: r.status, out: r.stdout, err: r.stderr, ms: Date.now() - started };
}

/**
 * Folder perintah palsu di depan PATH. Nama folder unik per pemanggil; isi skrip sh per perintah.
 * @param {string} name
 * @param {Record<string, string>} scripts
 */
function fakeBin(name, scripts) {
  const dir = path.join(tmp, `bin-${name}`);
  fs.mkdirSync(dir, { recursive: true });
  for (const [cmd, body] of Object.entries(scripts)) {
    fs.writeFileSync(path.join(dir, cmd), `#!/bin/sh\n${body}\n`, { mode: 0o755 });
  }
  return `${dir}:${process.env.PATH ?? ""}`;
}

/**
 * Jalankan fungsi dari setup/bootstrap.sh: file di-source (main tidak jalan), perintah sistem dipalsukan lewat PATH.
 * @param {string} script
 * @param {Record<string, string>} env
 */
function bootstrapFn(script, env) {
  const r = spawnSync("bash", ["-c", `set -Eeuo pipefail; source "${SETUP}/bootstrap.sh"; ${script}`], {
    env: { PATH: process.env.PATH ?? "", NO_COLOR: "1", ...env },
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
    timeout: 10000,
  });
  return { code: r.status, out: r.stdout, err: r.stderr };
}

/** Baris ringkasan seperti ui_kv (label rata kiri lebar 12, spasi, nilai). */
const kv = (/** @type {string} */ label, /** @type {string} */ value) => `${label.padEnd(12)} ${value}`;

/** Bagian setelah judul "Langkah" (rencana dry-run). */
const planOf = (/** @type {string} */ out) => {
  const parts = out.split("--- Langkah ---\n");
  assert.equal(parts.length, 2, out);
  return parts[1];
};

describe("bootstrap.sh (dry-run)", () => {
  /** @param {Record<string, string>} [extra] */
  const env = (extra = {}) => ({
    SP_OS_RELEASE: fixture("os-ok", UBUNTU),
    SP_MEMINFO: fixture("mem-960", MEM960),
    SP_ARCH: "x86_64",
    SP_NPROC: "1",
    SP_BOOTSTRAP_CONF: path.join(tmp, "tidak-ada.conf"),
    SP_SETUP_JSON: path.join(tmp, "tidak-ada.json"),
    SP_KEY_SOURCES: fixture("root-keys", "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIrootkey laptop\n"),
    SP_PASSWD_STATUS: "P",
    SP_LOG: path.join(tmp, "dry.log"),
    NO_COLOR: "1",
    // swapon palsu: server tanpa swap (swap mesin test tidak boleh memengaruhi hasil).
    PATH: fakeBin("no-swap", { swapon: "exit 0" }),
    ...extra,
  });

  it("bootstrap dry-run: --runtime php:8.6 --swap none --ssh-password no --yes", () => {
    const r = dryRun("bootstrap.sh", ["--user", "budi", "--runtime", "php:8.6", "--swap", "none", "--ssh-password", "no", "--yes"], env());
    assert.equal(r.code, 0, r.err + r.out);
    const lines = r.out.split("\n");
    assert.ok(lines.includes(kv("Bahasa", "PHP 8.6")), r.out);
    assert.ok(lines.includes(kv("Swap", "tanpa swap")), r.out);
    assert.ok(lines.some((l) => l.startsWith(kv("SSH", "key saja"))), r.out);
    assert.ok(lines.includes(kv("Platform", "Caddy · Node 24 (untuk perintah shiplite)")), r.out);
    assert.match(r.out, /Setup server baru\nUbuntu 24\.04\.1 LTS · 1 CPU · 1 GB RAM\n/);
    const plan = planOf(r.out);
    assert.ok(!plan.includes("Swap"), plan);
    assert.match(plan, /Firewall ufw/);
    assert.match(plan, /User budi/);
    assert.equal(r.out.trimEnd().split("\n").at(-1), "install.sh --runtime php:8.6");
    assert.ok(!r.out.includes("Lanjut?"));
  });

  it("bootstrap dry-run: bukan Ubuntu → berhenti di awal, exit 1", () => {
    const r = dryRun("bootstrap.sh", ["--user", "budi", "--yes"], env({
      SP_OS_RELEASE: fixture("os-debian", 'ID=debian\nVERSION_ID="12"\nPRETTY_NAME="Debian GNU/Linux 12"\n'),
    }));
    assert.equal(r.code, 1);
    assert.match(r.err, /Shiplite hanya untuk Ubuntu 24\.04 x86_64; server ini Debian GNU\/Linux 12 x86_64/);
    assert.ok(!r.out.includes("Ringkasan") && !r.out.includes("Langkah"), r.out);
  });

  it("bootstrap dry-run tanpa terminal: default dipakai, tidak bertanya", () => {
    // Tanpa SP_LOG dan NO_COLOR: dry-run tidak boleh butuh /var/log (root); log sementara dihapus lagi.
    const tmpdir = path.join(tmp, "tmpdir-dry");
    fs.mkdirSync(tmpdir, { recursive: true });
    const e = env({ TMPDIR: tmpdir });
    delete e.SP_LOG;
    delete e.NO_COLOR;
    const r = dryRun("bootstrap.sh", ["--user", "budi"], e);
    assert.equal(r.code, 0, r.err + r.out);
    assert.ok(r.ms < 5000, `${r.ms} ms`);
    const lines = r.out.split("\n");
    assert.ok(lines.includes(kv("Bahasa", "Node 24 · Python 3.12")), r.out);
    assert.ok(lines.includes(kv("Swap", "1G")), r.out);
    assert.match(planOf(r.out), /^Swap 1G$/m);
    assert.ok(lines.some((l) => l.startsWith(kv("SSH", "password atau key"))), r.out);
    assert.ok(lines.includes(kv("Keamanan", "ufw · fail2ban · update otomatis")), r.out);
    assert.ok(lines.includes(kv("Zona waktu", "Asia/Jakarta")), r.out);
    assert.ok(!r.out.includes("Lanjut?") && !r.out.includes("\x1b"), r.out);
    assert.equal(r.out.trimEnd().split("\n").at(-1), "install.sh --runtime node:24,python:3.12");
    assert.deepEqual(fs.readdirSync(tmpdir), []);

    // User belum punya password dan tidak ada terminal: berhenti sebelum mengubah apa pun.
    const stop = dryRun("bootstrap.sh", ["--user", "budi"], env({ SP_PASSWD_STATUS: "none" }));
    assert.equal(stop.code, 1);
    assert.match(stop.out + stop.err, /user budi belum punya password: buat user dan passwordnya dulu, atau jalankan dari terminal/);
    assert.ok(!stop.out.includes("Langkah"), stop.out);
  });

  it("bootstrap dry-run: pilihan dari opsi, preflight key SSH, dan opsi salah", () => {
    const r = dryRun(
      "bootstrap.sh",
      ["--user", "budi", "--runtime", "none", "--swap", "2G", "--firewall", "no", "--fail2ban", "no", "--auto-updates", "no", "--timezone", "keep"],
      env({ SP_SETUP_JSON: fixture("setup.json", "{}\n") }),
    );
    assert.equal(r.code, 0, r.err + r.out);
    assert.match(r.out, /^Update platform$/m);
    const lines = r.out.split("\n");
    assert.ok(lines.includes(kv("Bahasa", "tidak ada")), r.out);
    assert.ok(lines.includes(kv("Keamanan", "tidak ada")), r.out);
    assert.ok(lines.includes(kv("Zona waktu", "tidak diubah")), r.out);
    const plan = planOf(r.out);
    for (const skipped of ["Firewall", "fail2ban", "Update keamanan", "Zona waktu"]) assert.ok(!plan.includes(skipped), plan);
    for (const kept of ["Update sistem", "User budi", "SSH", "Batas log journald"]) assert.ok(plan.includes(kept), plan);
    assert.equal(r.out.trimEnd().split("\n").at(-1), "install.sh --runtime none");

    // --ssh-password no tanpa key sama sekali: berhenti supaya tidak terkunci.
    const nokey = dryRun("bootstrap.sh", ["--user", "budi", "--ssh-password", "no", "--yes"], env({ SP_KEY_SOURCES: path.join(tmp, "tidak-ada-key") }));
    assert.equal(nokey.code, 1);
    assert.match(nokey.out + nokey.err, /--ssh-password no butuh key SSH/);
    assert.ok(!nokey.out.includes("Langkah"), nokey.out);

    // Root hanya punya key command= dari cloud-init (tidak disalin, tidak bisa login): sama dengan tanpa key.
    const cloudOnly = fixture("root-cloud-only", 'command="echo login sebagai ubuntu;exit 142" ssh-ed25519 AAAAcloud cloud\n');
    const forced = dryRun("bootstrap.sh", ["--user", "budi", "--ssh-password", "no", "--yes"], env({ SP_KEY_SOURCES: cloudOnly }));
    assert.equal(forced.code, 1);
    assert.match(forced.out + forced.err, /--ssh-password no butuh key SSH/);
    assert.ok(!forced.out.includes("Langkah"), forced.out);

    const nouser = dryRun("bootstrap.sh", ["--yes"], env());
    assert.equal(nouser.code, 1);
    assert.match(nouser.err, /wajib: --user <nama-user>/);
    // root tidak bisa login lewat SSH setelah bootstrap: memakai root sebagai user harian = terkunci.
    const root = dryRun("bootstrap.sh", ["--user", "root", "--yes"], env());
    assert.equal(root.code, 1);
    assert.match(root.err, /--user root tidak bisa/);
    assert.ok(!root.out.includes("Ringkasan"), root.out);
    const bad = dryRun("bootstrap.sh", ["--user", "budi", "--swap", "2T"], env());
    assert.equal(bad.code, 2);
    assert.match(bad.err, /opsi tidak valid: --swap 2T/);
  });

  it("bootstrap dry-run: swap yang sudah ada tidak diubah (swapon palsu)", () => {
    const PATH = fakeBin("has-swap", { swapon: 'echo "/swapfile file 2G 0B -2"' });
    for (const [args, size] of [[[], "1G"], [["--swap", "2G"], "2G"]]) {
      const r = dryRun("bootstrap.sh", ["--user", "budi", "--yes", ...args], env({ PATH }));
      assert.equal(r.code, 0, r.err + r.out);
      assert.ok(r.out.split("\n").includes(kv("Swap", `${size} (dilewati: server sudah punya swap)`)), r.out);
      assert.ok(!planOf(r.out).includes("Swap"), r.out);
    }
    const created = dryRun("bootstrap.sh", ["--user", "budi", "--yes", "--swap", "2G"], env());
    assert.match(planOf(created.out), /^Swap 2G$/m);
  });

  it("bootstrap dry-run: user yang sudah ada sebagai akun sistem atau tanpa shell login ditolak", () => {
    const refused = [
      "www-data:x:33:33:www-data:/var/www:/usr/sbin/nologin",
      "budi:x:999:999::/home/budi:/bin/bash",
      "budi:x:1001:1001::/home/budi:/usr/sbin/nologin",
      "budi:x:1001:1001::/home/budi:/bin/false",
    ];
    for (const entry of refused) {
      const user = entry.split(":")[0];
      const r = dryRun("bootstrap.sh", ["--user", user, "--yes"], env({ SP_PASSWD_ENTRY: entry }));
      assert.equal(r.code, 1, `${entry}\n${r.out}${r.err}`);
      assert.match(r.err, new RegExp(`user ${user} sudah ada .*tidak bisa jadi user login harian`), entry);
      assert.ok(!r.out.includes("Ringkasan"), r.out);
    }
    const ok = dryRun("bootstrap.sh", ["--user", "budi", "--yes"], env({ SP_PASSWD_ENTRY: "budi:x:1001:1001::/home/budi:/bin/bash" }));
    assert.equal(ok.code, 0, ok.err + ok.out);
  });
});

describe("bootstrap.sh: langkah dengan perintah palsu", () => {
  it("copy_keys: hanya kalau user belum punya key; key yang sudah dicabut pemilik tidak kembali", () => {
    const me = os.userInfo().username;
    const home = path.join(tmp, "home-budi");
    fs.rmSync(home, { recursive: true, force: true });
    fs.mkdirSync(home);
    const env = {
      PATH: fakeBin("getent", { getent: `echo "budi:x:1001:1001::${home}:/bin/bash"` }),
      SP_KEY_SOURCES: [
        fixture("ak-root", 'ssh-ed25519 AAAAold oldlaptop\ncommand="echo login as ubuntu" ssh-ed25519 AAAAcloud cloud\n'),
        fixture("ak-ubuntu", "ssh-ed25519 AAAAold oldlaptop\nssh-ed25519 AAAAubuntu ubuntu"),
      ].join(" "),
    };
    const ak = path.join(home, ".ssh", "authorized_keys");

    // Belum ada authorized_keys: disalin tanpa duplikat dan tanpa key command=; folder 700, file 600.
    const first = bootstrapFn(`copy_keys ${me}`, env);
    assert.equal(first.code, 0, first.err);
    assert.equal(fs.readFileSync(ak, "utf8"), "ssh-ed25519 AAAAold oldlaptop\nssh-ed25519 AAAAubuntu ubuntu\n");
    assert.match(first.out, /^! 1 key dengan command=/m);
    assert.equal((fs.statSync(path.dirname(ak)).mode & 0o777).toString(8), "700");
    assert.equal((fs.statSync(ak).mode & 0o777).toString(8), "600");

    // Pemilik mengganti key laptop lama; bootstrap dijalankan ulang: key lama tidak ditambahkan lagi.
    fs.writeFileSync(ak, "ssh-ed25519 AAAAnew newlaptop\n");
    const again = bootstrapFn(`copy_keys ${me}`, env);
    assert.equal(again.code, 0, again.err);
    assert.equal(fs.readFileSync(ak, "utf8"), "ssh-ed25519 AAAAnew newlaptop\n");

    // File ada tapi tanpa key yang bisa dipakai login: disalin.
    fs.writeFileSync(ak, '# kosong\ncommand="x" ssh-ed25519 AAAAforced f\n');
    assert.equal(bootstrapFn(`copy_keys ${me}`, env).code, 0);
    assert.match(fs.readFileSync(ak, "utf8"), /^ssh-ed25519 AAAAold oldlaptop$/m);
  });

  it("firewall: port SSH dari sshd -T, SSH_CONNECTION, ss (sshd) dan ssh.socket dibuka sebelum ufw enable", () => {
    const log = path.join(tmp, "ufw.log");
    fs.rmSync(log, { force: true });
    const listen = [
      'LISTEN 0 128 0.0.0.0:2203 0.0.0.0:* users:(("sshd",pid=5,fd=3),("systemd",pid=1,fd=50))',
      'LISTEN 0 4096 *:9090 *:* users:(("systemd",pid=1,fd=40))',
      'LISTEN 0 511 0.0.0.0:8080 0.0.0.0:* users:(("node",pid=7,fd=3))',
    ].join("\n");
    const PATH = fakeBin("fw", {
      dpkg: "exit 0",
      ufw: `echo "$*" >> "${log}"`,
      sshd: 'printf "port 22\\nport 2201\\n"',
      ss: `cat <<'X'\n${listen}\nX`,
      systemctl: 'if [ "$1" = show ]; then printf "[::]:2204 (Stream)\\n0.0.0.0:22 (Stream)\\n"; fi',
    });
    const r = bootstrapFn("step_firewall", { PATH, SP_SSHD_RUN_DIR: tmp, SSH_CONNECTION: "203.0.113.10 50000 203.0.113.20 2202" });
    assert.equal(r.code, 0, r.err + r.out);
    const calls = fs.readFileSync(log, "utf8").trim().split("\n");
    assert.equal(calls.at(-1), "--force enable", calls.join("\n"));
    assert.equal(calls.filter((c) => c === "--force enable").length, 1);
    for (const allow of ["OpenSSH", "2201/tcp", "2202/tcp", "2203/tcp", "2204/tcp", "80/tcp", "443/tcp"]) {
      assert.ok(calls.includes(`allow ${allow}`), `${allow}\n${calls.join("\n")}`);
    }
    assert.ok(!calls.some((c) => /9090|8080|allow 22\/tcp/.test(c)), calls.join("\n"));
  });

  it("sshd tanpa /run/sshd (ssh.socket di Ubuntu 24.04): folder dibuat dulu, jadi cek config dan port SSH tetap jalan", () => {
    const dir = path.join(tmp, "sshd-run");
    fs.rmSync(dir, { recursive: true, force: true });
    fs.mkdirSync(dir);
    const runDir = path.join(dir, "run-sshd");
    const conf = path.join(dir, "00-hardening.conf");
    const log = path.join(dir, "calls.log");
    const env = {
      PATH: fakeBin("sshd-run", {
        // Seperti sshd asli: -t dan -T gagal kalau folder privilege separation tidak ada.
        sshd: `[ -d "${runDir}" ] || { echo "Missing privilege separation directory: ${runDir}" >&2; exit 255; }\n[ "$1" = -T ] && echo "port 2201"\nexit 0`,
        systemctl: `if [ "$1" != show ]; then echo "systemctl $*" >> "${log}"; fi`,
        dpkg: "exit 0",
        ss: "exit 0",
        ufw: `echo "ufw $*" >> "${log}"`,
      }),
      SP_SSHD_CONF: conf,
      SP_SSHD_RUN_DIR: runDir,
    };

    const ssh = bootstrapFn("CH_SSH_PASSWORD=yes; step_ssh", env);
    assert.equal(ssh.code, 0, ssh.err + ssh.out);
    assert.match(fs.readFileSync(conf, "utf8"), /^PermitRootLogin no\nPasswordAuthentication yes$/m);
    assert.equal((fs.statSync(runDir).mode & 0o777).toString(8), "755");
    assert.match(fs.readFileSync(log, "utf8"), /^systemctl restart ssh$/m);

    fs.rmSync(runDir, { recursive: true });
    const fw = bootstrapFn("step_firewall", env);
    assert.equal(fw.code, 0, fw.err + fw.out);
    assert.match(fs.readFileSync(log, "utf8"), /^ufw allow 2201\/tcp$/m);
  });
});

describe("install.sh (dry-run)", () => {
  /**
   * `ss` palsu lewat PATH: mencetak baris LISTEN yang diberikan.
   * @param {string} name
   * @param {string} listen
   */
  const fakeSs = (name, listen) => {
    const dir = path.join(tmp, `bin-${name}`);
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, "ss"), `#!/bin/sh\ncat <<'X'\n${listen}\nX\n`, { mode: 0o755 });
    return `${dir}:${process.env.PATH ?? ""}`;
  };
  const CADDY_ONLY = [
    'LISTEN 0 4096 *:443 *:* users:(("caddy",pid=900,fd=7))',
    'LISTEN 0 128 0.0.0.0:22 0.0.0.0:* users:(("sshd",pid=1,fd=3))',
  ].join("\n");
  /** @param {Record<string, string>} [extra] */
  const env = (extra = {}) => ({
    PATH: fakeSs("caddy", CADDY_ONLY),
    SP_SETUP_JSON: path.join(tmp, "tidak-ada.json"),
    SP_LOG: path.join(tmp, "install-dry.log"),
    NO_COLOR: "1",
    ...extra,
  });

  it("install dry-run: nginx di port 80 → berhenti", () => {
    const nginx = 'LISTEN 0 511 0.0.0.0:80 0.0.0.0:* users:(("nginx",pid=812,fd=6),("nginx",pid=811,fd=6))';
    const r = dryRun("install.sh", [], env({ PATH: fakeSs("nginx", nginx) }));
    assert.equal(r.code, 1);
    assert.match(r.err, /port 80\/443 dipakai nginx; Shiplite butuh server khusus \(lihat README\)/);
    assert.ok(!r.out.includes("Langkah"), r.out);
  });

  it("install dry-run di server lama (tanpa setup.json, tanpa --runtime): ensure tanpa --runtime", () => {
    const r = dryRun("install.sh", [], env());
    assert.equal(r.code, 0, r.err + r.out);
    assert.match(r.out, /^Pasang platform$/m);
    const plan = planOf(r.out);
    assert.ok(!plan.includes("Python"), plan);
    assert.match(plan, /Caddy/);
    assert.match(plan, /Node\.js 24/);
    assert.match(plan, /app-worker@/);
    assert.equal(r.out.trimEnd().split("\n").at(-1), "shiplite runtime ensure");
  });

  it("install dry-run: --runtime diteruskan ke ensure; setup.json ada → Update platform; opsi salah exit 2", () => {
    const r = dryRun("install.sh", ["--runtime", "php:8.6"], env({ SP_SETUP_JSON: fixture("setup.json", "{}\n") }));
    assert.equal(r.code, 0, r.err + r.out);
    assert.match(r.out, /^Update platform$/m);
    assert.equal(r.out.trimEnd().split("\n").at(-1), "shiplite runtime ensure --runtime php:8.6");
    assert.equal(dryRun("install.sh", ["--runtime", "ruby:3"], env()).code, 2);
    const unknown = dryRun("install.sh", ["--swap", "2G"], env());
    assert.equal(unknown.code, 2);
    assert.match(unknown.err, /opsi tidak dikenal: --swap/);
  });
});

// ---------------------------------------------------------------- lokasi Shiplite: satu sumber di JS, satu di bash

/**
 * Jalankan fungsi dari setup/install.sh: file di-source (main tidak jalan), perintah sistem dipalsukan lewat PATH.
 * @param {string} script
 * @param {Record<string, string>} env
 */
function installFn(script, env) {
  const r = spawnSync("bash", ["-c", `set -Eeuo pipefail; source "${SETUP}/install.sh"; ${script}`], {
    // SP_DRY_RUN: pengaman kalau main ikut jalan saat di-source.
    env: { PATH: process.env.PATH ?? "", NO_COLOR: "1", SP_DRY_RUN: "1", SP_LOG: path.join(tmp, "install-fn.log"), ...env },
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
    timeout: 10000,
  });
  return { code: r.status, out: r.stdout, err: r.stderr };
}

/**
 * step_cli dengan semua perintah yang mengubah sistem dipalsukan: yang dicatat hanya symlink (ln).
 * @returns {string[]} argumen tiap pemanggilan ln
 */
function cliLinks() {
  const log = path.join(tmp, "step-cli.log");
  fs.rmSync(log, { force: true });
  const noop = "exit 0";
  const PATH = fakeBin("step-cli", { rm: noop, mkdir: noop, cp: noop, chown: noop, chmod: noop, mv: noop, ln: `echo "$*" >> "${log}"` });
  const r = installFn("step_cli", { PATH });
  assert.equal(r.code, 0, r.err + r.out);
  return fs.readFileSync(log, "utf8").trimEnd().split("\n");
}

describe("lokasi Shiplite", () => {
  it("paths.sh: lokasi sama dengan platformPaths() di JS", () => {
    const r = spawnSync("bash", ["-c", `set -u; source "${LIB}/paths.sh"; printf '%s\\n' "$SL_ETC" "$SL_LIB" "$SL_VAR_LIB" "$SL_BACKUP_TMP" "$SL_LOG_DIR" "$SL_BIN"`], {
      encoding: "utf8",
    });
    assert.equal(r.status, 0, r.stderr);
    const [etc, lib, varLib, backupTmp, logDir, bin] = r.stdout.trimEnd().split("\n");
    assert.deepEqual(
      { etc, lib, varLib, backupTmp, logDir, bin },
      { etc: "/etc/shiplite", lib: "/usr/local/lib/shiplite", varLib: "/var/lib/shiplite", backupTmp: "/var/tmp/shiplite-backup", logDir: "/var/log/shiplite", bin: "/usr/local/bin" },
    );
    const paths = platformPaths();
    for (const file of [paths.setupConfig, paths.backupConfig, paths.dnsConfig, paths.panelConfig]) assert.equal(path.dirname(file), etc, file);
    assert.equal(paths.libDir, lib);
    assert.equal(path.dirname(paths.backupState), varLib);
    assert.equal(paths.backupTmp, backupTmp);
    assert.equal(path.dirname(paths.deploySsh), bin);
    assert.equal(path.dirname(paths.deployBin), bin);
    assert.equal(paths.agentSocket, "/run/shiplite/agent.sock");
  });

  it("choices.sh men-source paths.sh: bootstrap.conf bawaan di /etc/shiplite", () => {
    assert.equal(sh('echo "$SL_ETC"').out, "/etc/shiplite\n");
  });

  it("install.sh memasang perintah shiplite, shiplite-deploy, shiplite-deploy-ssh, shiplite-agent, dan alias app → shiplite", () => {
    const links = cliLinks();
    assert.deepEqual(links, [
      "-sfn /usr/local/lib/shiplite/bin/shiplite /usr/local/bin/shiplite",
      "-sfn /usr/local/lib/shiplite/bin/shiplite-deploy /usr/local/bin/shiplite-deploy",
      "-sfn /usr/local/lib/shiplite/bin/shiplite-deploy-ssh /usr/local/bin/shiplite-deploy-ssh",
      "-sfn /usr/local/lib/shiplite/bin/shiplite-agent /usr/local/bin/shiplite-agent",
      "-sfn /usr/local/bin/shiplite /usr/local/bin/app",
    ]);
    for (const cmd of ["shiplite", "shiplite-deploy", "shiplite-deploy-ssh", "shiplite-agent"]) {
      assert.ok(fs.statSync(path.resolve(import.meta.dirname, "../bin", cmd)).mode & 0o100, `bin/${cmd} harus ada dan bisa dijalankan`);
    }
  });

  it("rantai deploy key konsisten: authorizedKeyLine memakai paths.deploySsh, shiplite-deploy-ssh exec sudo paths.deployBin, sudoers mengizinkan paths.deployBin", () => {
    const paths = platformPaths();
    const links = cliLinks();

    // 1. authorized_keys user deploy: perintah paksa = paths.deploySsh, yang dipasang install.sh.
    const line = authorizedKeyLine("words", "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIExample laptop", paths.deploySsh);
    assert.equal(line, `restrict,command="${paths.deploySsh} words" ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIExample deploy-words`);
    assert.ok(links.includes(`-sfn ${paths.libDir}/bin/shiplite-deploy-ssh ${paths.deploySsh}`), links.join("\n"));

    // 2. shiplite-deploy-ssh meneruskan ke sudo -n paths.deployBin, yang juga dipasang install.sh.
    const sudoLog = path.join(tmp, "sudo.log");
    fs.rmSync(sudoLog, { force: true });
    const ssh = spawnSync(path.resolve(import.meta.dirname, "../bin/shiplite-deploy-ssh"), ["words"], {
      env: { PATH: fakeBin("chain-sudo", { sudo: `echo "$*" > "${sudoLog}"` }), SSH_ORIGINAL_COMMAND: "deploy abcdef1 pemilik/repo" },
      encoding: "utf8",
    });
    assert.equal(ssh.status, 0, ssh.stderr);
    assert.equal(fs.readFileSync(sudoLog, "utf8"), `-n ${paths.deployBin} words abcdef1 pemilik/repo\n`);
    assert.ok(links.includes(`-sfn ${paths.libDir}/bin/shiplite-deploy ${paths.deployBin}`), links.join("\n"));

    // 3. sudoers: user deploy hanya boleh menjalankan paths.deployBin.
    const sudoers = path.join(tmp, "sudoers-out");
    const args = path.join(tmp, "sudoers-args");
    fs.rmSync(sudoers, { force: true });
    const PATH = fakeBin("chain-sudoers", { visudo: "exit 0", install: `echo "$*" > "${args}"; cp "$3" "${sudoers}"` });
    const r = installFn("step_sudoers", { PATH });
    assert.equal(r.code, 0, r.err + r.out);
    assert.equal(fs.readFileSync(sudoers, "utf8"), `deploy ALL=(root) NOPASSWD: ${paths.deployBin}\n`);
    assert.match(fs.readFileSync(args, "utf8"), /^-m 440 \S+ \/etc\/sudoers\.d\/shiplite\n$/);
  });
});

describe("install.sh step_panel", () => {
  it("menjalankan panel-deploy hanya kalau panel.json ada; gagal = peringatan, install tetap selesai (exit 0)", () => {
    const log = path.join(tmp, "panel-calls.log");
    const panelJson = path.join(tmp, "panel.json");
    const run = (/** @type {string} */ body, /** @type {string} */ json) => {
      fs.rmSync(log, { force: true });
      fs.rmSync(panelJson, { force: true });
      if (json !== "") fs.writeFileSync(panelJson, json);
      const bin = path.join(tmp, "panel-shiplite");
      fs.writeFileSync(bin, `#!/bin/sh\necho "$*" >> "${log}"\n${body}\n`, { mode: 0o755 });
      return installFn("step_panel", { SP_PANEL_JSON: panelJson, SP_SHIPLITE_BIN: bin });
    };

    // Belum pernah dipasang (tanpa panel.json): tidak dijalankan, tidak ada peringatan.
    const none = run("exit 0", "");
    assert.equal(none.code, 0, none.err + none.out);
    assert.equal(fs.existsSync(log), false);
    assert.ok(!none.out.includes("!"), none.out);

    // Sudah pernah: dijalankan tanpa --domain (domain tersimpan dipakai panel-deploy).
    const ok = run("exit 0", '{"domain":"panel.example.com"}\n');
    assert.equal(ok.code, 0, ok.err + ok.out);
    assert.equal(fs.readFileSync(log, "utf8"), "panel-deploy\n");

    // Gagal: peringatan "! ..." dengan petunjuk, tetap exit 0.
    const failed = run('echo "✗ env kosong" >&2; exit 1', '{"domain":"panel.example.com"}\n');
    assert.equal(failed.code, 0, failed.err + failed.out);
    assert.match(failed.out, /^! Panel gagal dipasang ulang/m);
    assert.match(failed.out, /sudo shiplite panel-deploy/);
  });

  it("install dry-run menampilkan langkah Panel; panel-deploy jalan setelah agent, backup, dan Caddy", () => {
    const listen = 'LISTEN 0 128 0.0.0.0:22 0.0.0.0:* users:(("sshd",pid=1,fd=3))';
    const PATH = fakeBin("ss-panel", { ss: `cat <<'X'\n${listen}\nX` });
    const r = dryRun("install.sh", [], { PATH, SP_SETUP_JSON: path.join(tmp, "tidak-ada.json"), SP_LOG: path.join(tmp, "panel-dry.log"), NO_COLOR: "1" });
    assert.equal(r.code, 0, r.err + r.out);
    const lines = planOf(r.out).split("\n");
    const at = (/** @type {RegExp} */ re) => lines.findIndex((l) => re.test(l));
    assert.ok(at(/^Panel/) > at(/^Config Caddy/), r.out);
    assert.ok(at(/^Panel/) > at(/^Agent untuk panel/), r.out);
  });
});

// ---------------------------------------------------------------- versi dan isi paket rilis

const REPO = path.resolve(import.meta.dirname, "../..");

/**
 * Paket palsu di tmp: engine/setup (salinan asli) + file-file yang diberikan (path relatif → isi).
 * @param {string} name
 * @param {Record<string, string>} files
 */
function fakePackage(name, files) {
  const root = path.join(tmp, name);
  fs.rmSync(root, { recursive: true, force: true });
  fs.cpSync(SETUP, path.join(root, "engine", "setup"), { recursive: true });
  for (const [rel, content] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(root, rel)), { recursive: true });
    fs.writeFileSync(path.join(root, rel), content);
  }
  return root;
}

/**
 * Jalankan skrip bash yang men-source <paket>/engine/setup/<file> (main tidak jalan).
 * @param {string} pkg
 * @param {string} file mis. "lib/choices.sh" atau "install.sh"
 * @param {string} script
 */
function pkgFn(pkg, file, script) {
  const r = spawnSync("bash", ["-c", `set -Eeuo pipefail; source "${pkg}/engine/setup/${file}"; ${script}`], {
    env: { PATH: process.env.PATH ?? "", NO_COLOR: "1", SP_DRY_RUN: "1", SP_LOG: path.join(tmp, "pkg-fn.log") },
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
    timeout: 10000,
  });
  return { code: r.status, out: r.stdout, err: r.stderr };
}

describe("versi Shiplite di skrip setup", () => {
  it("SP_VERSION dibaca dari VERSION di akar paket; tanpa file atau isinya aneh → dev", () => {
    const version = fs.readFileSync(path.join(REPO, "VERSION"), "utf8").trim();
    assert.match(version, /^\d+\.\d+\.\d+$/);
    assert.equal(sh('echo "$SP_VERSION"').out, `${version}\n`);

    const rc = fakePackage("pkg-rc", { VERSION: "1.2.3-rc.4\n" });
    assert.equal(pkgFn(rc, "lib/choices.sh", 'echo "$SP_VERSION"').out, "1.2.3-rc.4\n");
    const none = fakePackage("pkg-none", {});
    assert.equal(pkgFn(none, "lib/choices.sh", 'echo "$SP_VERSION"').out, "dev\n");
    const odd = fakePackage("pkg-odd", { VERSION: "\u001b[31mmerah\n" });
    assert.equal(pkgFn(odd, "lib/choices.sh", 'echo "$SP_VERSION"').out, "dev\n");
  });

  it("install dry-run menampilkan versi paket di judul", () => {
    const listen = 'LISTEN 0 128 0.0.0.0:22 0.0.0.0:* users:(("sshd",pid=1,fd=3))';
    const PATH = fakeBin("ss-versi", { ss: `cat <<'X'\n${listen}\nX` });
    const r = dryRun("install.sh", [], { PATH, SP_SETUP_JSON: path.join(tmp, "tidak-ada.json"), SP_LOG: path.join(tmp, "versi.log"), NO_COLOR: "1" });
    assert.equal(r.code, 0, r.err + r.out);
    assert.match(r.out, new RegExp(`^Shiplite ${fs.readFileSync(path.join(REPO, "VERSION"), "utf8").trim().replaceAll(".", "\\.")}$`, "m"));
  });
});

describe("install.sh menyalin isi paket ke libDir", () => {
  it("paket rilis: VERSION, COMMIT, bundle panel (dist, node_modules, package.json, deploy.template.json), release/", () => {
    const pkg = fakePackage("pkg-full", {
      VERSION: "0.1.0\n",
      COMMIT: `${"a".repeat(40)}\n`,
      "panel/dist/index.js": "// panel\n",
      "panel/dist/web/index.html": "<!doctype html>\n",
      "panel/node_modules/hono/package.json": "{}\n",
      "panel/package.json": "{}\n",
      "panel/deploy.template.json": "{}\n",
      "panel/src/index.ts": "// sumber, tidak ikut\n",
      "release/smoke-test.sh": "echo ok\n",
    });
    const dest = path.join(tmp, "lib-full");
    fs.rmSync(dest, { recursive: true, force: true });
    fs.mkdirSync(dest);
    const r = pkgFn(pkg, "install.sh", `copy_package_files "${dest}"`);
    assert.equal(r.code, 0, r.err + r.out);
    assert.ok(!r.out.includes("! "), r.out);
    assert.equal(fs.readFileSync(path.join(dest, "VERSION"), "utf8"), "0.1.0\n");
    assert.equal(fs.readFileSync(path.join(dest, "COMMIT"), "utf8"), `${"a".repeat(40)}\n`);
    for (const rel of ["dist/index.js", "dist/web/index.html", "node_modules/hono/package.json", "package.json", "deploy.template.json"]) {
      assert.ok(fs.existsSync(path.join(dest, "panel", rel)), rel);
    }
    assert.ok(!fs.existsSync(path.join(dest, "panel", "src")), "sumber panel tidak ikut");
    assert.equal(fs.readFileSync(path.join(dest, "release", "smoke-test.sh"), "utf8"), "echo ok\n");
  });

  it("checkout dev tanpa COMMIT dan tanpa panel yang sudah di-build: peringatan, tidak gagal", () => {
    const pkg = fakePackage("pkg-dev", { VERSION: "0.1.0\n", "panel/src/index.ts": "// belum di-build\n", "panel/package.json": "{}\n" });
    const dest = path.join(tmp, "lib-dev");
    fs.rmSync(dest, { recursive: true, force: true });
    fs.mkdirSync(dest);
    const r = pkgFn(pkg, "install.sh", `copy_package_files "${dest}"`);
    assert.equal(r.code, 0, r.err + r.out);
    assert.match(r.out, /^! .*COMMIT/m);
    assert.match(r.out, /^! .*panel/m);
    assert.deepEqual(fs.readdirSync(dest), ["VERSION"]);
  });

  it("step_cli memanggil copy_package_files untuk folder baru sebelum dipindah ke libDir", () => {
    const log = path.join(tmp, "step-cli-copy.log");
    fs.rmSync(log, { force: true });
    const noop = "exit 0";
    const PATH = fakeBin("step-cli-copy", { rm: noop, mkdir: noop, cp: `echo "cp $*" >> "${log}"`, chown: noop, chmod: noop, mv: noop, ln: noop });
    const r = installFn("step_cli", { PATH });
    assert.equal(r.code, 0, r.err + r.out);
    const calls = fs.readFileSync(log, "utf8");
    assert.match(calls, new RegExp(`^cp ${REPO}/VERSION /usr/local/lib/shiplite\\.new/VERSION$`, "m"));
  });
});
