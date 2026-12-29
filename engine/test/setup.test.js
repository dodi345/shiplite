// @ts-check
// Pustaka setup bash (setup/lib/choices.sh, setup/lib/ui.sh): dijalankan lewat `bash -c`, tanpa TTY, NO_COLOR=1.
// setup/bootstrap.sh dan setup/install.sh: hanya SP_DRY_RUN=1 (tanpa root, tanpa mengubah sistem).
import assert from "node:assert/strict";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { after, before, describe, it } from "node:test";
import { spawn, spawnSync } from "node:child_process";
import { pathToFileURL } from "node:url";
import { authorizedKeyLine } from "../lib/keys.js";
import { platformPaths } from "../lib/system.js";

const LIB = path.resolve(import.meta.dirname, "../setup/lib");
/** Baris pertama file status bootstrap: versi paket (VERSION di akar repo) yang mencatatnya. */
const STATE_HEADER = `version=${fs.readFileSync(path.resolve(import.meta.dirname, "../../VERSION"), "utf8").trim()}`;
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
    assert.equal(sh("sp_runtime_versions php").out.trim(), "8.3 8.4 8.5 8.6");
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
    assert.equal(sh("sp_parse_args --swap 2T").err.trim(), "opsi tidak valid: --swap 2T (misalnya 2G, 512M, atau none)");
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

  it("preflight: USER HAS_TTY PASSWD_STATUS KEY_COUNT SSH_PASSWORD USER_FROM_SUDO ROOT_MODE", () => {
    const pf = (/** @type {string} */ args) => sh(`sp_preflight ${args}`);
    // --user (bukan dari sudo): password dibuat lewat /dev/tty; tanpa terminal = berhenti.
    const a = pf("budi 0 NP 1 yes 0 0");
    assert.equal(a.code, 1);
    assert.equal(a.out, "pengguna budi belum memiliki kata sandi dan tidak ada terminal untuk membuatnya: jalankan dari terminal, atau buat kata sandi terlebih dahulu (sudo passwd budi)\n");
    assert.equal(pf("budi 0 none 1 yes 0 0").code, 1);
    assert.equal(pf("budi 0 P 0 yes 0 0").code, 0);
    assert.equal(pf("budi 1 NP 0 yes 0 0").code, 0);
    // Dari sudo: password tidak diminta; cukup punya kata sandi atau kunci SSH.
    assert.equal(pf("budi 0 NP 1 yes 1 0").code, 0);
    assert.equal(pf("budi 0 P 0 yes 1 0").code, 0);
    const s = pf("budi 1 NP 0 yes 1 0");
    assert.equal(s.code, 1);
    assert.equal(s.out, "pengguna budi tidak memiliki kata sandi maupun kunci SSH: setelah login root dinonaktifkan, Anda tidak dapat masuk lagi. Tambahkan kunci SSH atau buat kata sandi terlebih dahulu (sudo passwd budi)\n");
    // --ssh-password no tanpa key: berhenti di semua mode.
    const b = pf("budi 1 P 0 no 0 0");
    assert.equal(b.code, 1);
    assert.equal(b.out, "--ssh-password no memerlukan kunci SSH: tidak ada kunci di /root/.ssh/authorized_keys atau milik budi; tambahkan kunci terlebih dahulu agar Anda tidak terkunci\n");
    assert.equal(pf("budi 1 P 2 no 0 0").code, 0);
    assert.equal(pf("budi 0 P 0 no 1 0").code, 1);
    // Root langsung: tanpa user harian; password tidak relevan, --ssh-password no butuh key root.
    assert.equal(pf("root 0 NP 0 yes 0 1").code, 0);
    assert.equal(pf("root 0 NP 1 no 0 1").code, 0);
    const r = pf("root 0 P 0 no 0 1");
    assert.equal(r.code, 1);
    assert.match(r.out, /^--ssh-password no memerlukan kunci SSH: tidak ada kunci di \/root\/\.ssh\/authorized_keys/);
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

    const bad = sh("ui_init; ui_step 'Gagal terlebih dahulu' -- bash -c 'for i in $(seq 1 30); do echo baris$i; done; exit 7'", { SP_LOG: log });
    assert.equal(bad.code, 7);
    assert.match(bad.out, /==> Gagal terlebih dahulu\n {3}GAGAL \(kode 7\)\n/);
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
 * Jalankan setup/<script> dengan SP_DRY_RUN=1, stdin /dev/null (tanpa terminal) atau pipa berisi `input`.
 * @param {string} script
 * @param {string[]} args
 * @param {Record<string, string>} env
 * @param {string} [input] isi stdin (pipa, bukan terminal)
 */
function dryRun(script, args, env, input) {
  const started = Date.now();
  const r = spawnSync("bash", [path.join(SETUP, script), ...args], {
    env: { PATH: process.env.PATH ?? "", SP_DRY_RUN: "1", ...env },
    encoding: "utf8",
    stdio: [input === undefined ? "ignore" : "pipe", "pipe", "pipe"],
    input,
    timeout: 60000,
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
    timeout: 60000,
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
    SP_HAS_TTY: "0",
    SP_BOOTSTRAP_STATE: path.join(tmp, "tidak-ada.state"),
    SP_LOG: path.join(tmp, "dry.log"),
    NO_COLOR: "1",
    // swapon palsu: server tanpa swap (swap mesin test tidak boleh memengaruhi hasil).
    SP_SSHD_CONF: path.join(tmp, "tidak-ada-sshd.conf"),
    PATH: fakeBin("no-swap", { swapon: "exit 0", sshd: "exit 1" }),
    ...extra,
  });

  it("bootstrap dry-run: --runtime php:8.6 --swap none --ssh-password no --yes", () => {
    const r = dryRun("bootstrap.sh", ["--user", "budi", "--runtime", "php:8.6", "--swap", "none", "--ssh-password", "no", "--yes"], env());
    assert.equal(r.code, 0, r.err + r.out);
    const lines = r.out.split("\n");
    assert.ok(lines.includes(kv("Bahasa", "PHP 8.6")), r.out);
    assert.ok(lines.includes(kv("Swap", "tanpa swap")), r.out);
    assert.ok(lines.some((l) => l.startsWith(kv("SSH", "kunci SSH saja"))), r.out);
    assert.ok(lines.includes(kv("Platform", "Caddy · Node 24 (untuk perintah shiplite)")), r.out);
    assert.match(r.out, /Setup server baru\nUbuntu 24\.04\.1 LTS · 1 CPU · 1 GB RAM\n/);
    const plan = planOf(r.out);
    assert.ok(!plan.includes("Swap"), plan);
    assert.match(plan, /Firewall ufw/);
    assert.match(plan, /Pengguna budi/);
    assert.equal(r.out.trimEnd().split("\n").at(-3), "install.sh --runtime php:8.6");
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
    assert.ok(lines.some((l) => l.startsWith(kv("SSH", "kata sandi atau kunci SSH"))), r.out);
    assert.ok(lines.includes(kv("Keamanan", "ufw · fail2ban · update otomatis")), r.out);
    assert.ok(lines.includes(kv("Zona waktu", "Asia/Jakarta")), r.out);
    assert.ok(!r.out.includes("Lanjut?") && !r.out.includes("\x1b"), r.out);
    assert.equal(r.out.trimEnd().split("\n").at(-3), "install.sh --runtime node:24,python:3.12");
    assert.deepEqual(fs.readdirSync(tmpdir), []);

    // User belum memiliki kata sandi dan tidak ada terminal: berhenti sebelum mengubah apa pun.
    const stop = dryRun("bootstrap.sh", ["--user", "budi"], env({ SP_PASSWD_STATUS: "none" }));
    assert.equal(stop.code, 1);
    assert.match(stop.err, /pengguna budi belum memiliki kata sandi dan tidak ada terminal untuk membuatnya: jalankan dari terminal, atau buat kata sandi terlebih dahulu \(sudo passwd budi\)/);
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
    for (const kept of ["Update sistem", "Pengguna budi", "SSH", "Batas log journald"]) assert.ok(plan.includes(kept), plan);
    assert.equal(r.out.trimEnd().split("\n").at(-3), "install.sh --runtime none");

    // --ssh-password no tanpa key sama sekali: berhenti supaya tidak terkunci.
    const nokey = dryRun("bootstrap.sh", ["--user", "budi", "--ssh-password", "no", "--yes"], env({ SP_KEY_SOURCES: path.join(tmp, "tidak-ada-key") }));
    assert.equal(nokey.code, 1);
    assert.match(nokey.out + nokey.err, /--ssh-password no memerlukan kunci SSH/);
    assert.ok(!nokey.out.includes("Langkah"), nokey.out);

    // Root hanya punya key command= dari cloud-init (tidak disalin, tidak bisa login): sama dengan tanpa key.
    const cloudOnly = fixture("root-cloud-only", 'command="echo login sebagai ubuntu;exit 142" ssh-ed25519 AAAAcloud cloud\n');
    const forced = dryRun("bootstrap.sh", ["--user", "budi", "--ssh-password", "no", "--yes"], env({ SP_KEY_SOURCES: cloudOnly }));
    assert.equal(forced.code, 1);
    assert.match(forced.out + forced.err, /--ssh-password no memerlukan kunci SSH/);
    assert.ok(!forced.out.includes("Langkah"), forced.out);

    // root tidak bisa login lewat SSH setelah bootstrap: memakai root sebagai user harian = terkunci.
    const root = dryRun("bootstrap.sh", ["--user", "root", "--yes"], env());
    assert.equal(root.code, 1);
    assert.match(root.err, /--user root tidak dapat digunakan/);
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
      assert.ok(r.out.split("\n").includes(kv("Swap", `${size} (dilewati: server sudah memiliki swap)`)), r.out);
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
      assert.match(r.err, new RegExp(`pengguna ${user} sudah ada .*tidak dapat digunakan untuk login harian`), entry);
      assert.ok(!r.out.includes("Ringkasan"), r.out);
    }
    const ok = dryRun("bootstrap.sh", ["--user", "budi", "--yes"], env({ SP_PASSWD_ENTRY: "budi:x:1001:1001::/home/budi:/bin/bash" }));
    assert.equal(ok.code, 0, ok.err + ok.out);
  });
});

describe("bootstrap.sh: satu baris (user harian, terminal, lanjut)", () => {
  const KEY = "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIrootkey laptop\n";
  /** @param {Record<string, string>} [extra] */
  const env = (extra = {}) => ({
    SP_OS_RELEASE: fixture("os-ok", UBUNTU),
    SP_MEMINFO: fixture("mem-960", MEM960),
    SP_ARCH: "x86_64",
    SP_NPROC: "1",
    SP_BOOTSTRAP_CONF: path.join(tmp, "tidak-ada.conf"),
    SP_SETUP_JSON: path.join(tmp, "tidak-ada.json"),
    SP_KEY_SOURCES: fixture("root-keys", KEY),
    SP_ROOT_KEYS: fixture("root-keys", KEY),
    SP_PASSWD_STATUS: "P",
    SP_HAS_TTY: "0",
    SP_BOOTSTRAP_STATE: path.join(tmp, "tidak-ada.state"),
    SP_LOG: path.join(tmp, "satu-baris.log"),
    NO_COLOR: "1",
    SP_SSHD_CONF: path.join(tmp, "tidak-ada-sshd.conf"),
    PATH: fakeBin("no-swap", { swapon: "exit 0", sshd: "exit 1" }),
    ...extra,
  });
  const BUDI = "budi:x:1001:1001::/home/budi:/bin/bash";

  it("SUDO_USER=budi tanpa --user: user harian budi, password tidak diminta walau status NP (punya key)", () => {
    const r = dryRun("bootstrap.sh", [], env({ SUDO_USER: "budi", SP_PASSWD_ENTRY: BUDI, SP_PASSWD_STATUS: "NP" }));
    assert.equal(r.code, 0, r.err + r.out);
    const plan = planOf(r.out);
    assert.match(plan, /^Pengguna budi \(sudo, kunci SSH\)$/m);
    assert.match(plan, /^SSH: kata sandi atau kunci, tanpa login root$/m);
    assert.ok(r.out.split("\n").some((l) => l.startsWith(kv("SSH", "kata sandi atau kunci SSH · root tidak dapat login"))), r.out);

    // set_password: user dari sudo tidak pernah ditanya (passwd tidak dijalankan).
    const log = path.join(tmp, "passwd-sudo.log");
    fs.rmSync(log, { force: true });
    const PATH = fakeBin("passwd-sudo", { passwd: `echo "passwd $*" >> "${log}"` });
    const fn = bootstrapFn("USER_NAME=budi USER_FROM_SUDO=1 CH_SSH_PASSWORD=yes; set_password", { PATH, SP_PASSWD_STATUS: "NP" });
    assert.equal(fn.code, 0, fn.err + fn.out);
    assert.equal(fs.existsSync(log), false);
  });

  it("set_password untuk --user: passwd membaca dari /dev/tty, bukan stdin", () => {
    const log = path.join(tmp, "passwd-tty.log");
    fs.rmSync(log, { force: true });
    const PATH = fakeBin("passwd-tty", { passwd: `if [ -t 0 ]; then echo "passwd $* tty" >> "${log}"; else echo "passwd $* bukan-tty" >> "${log}"; fi` });
    const body = `set -Eeuo pipefail; source "${SETUP}/bootstrap.sh"; USER_NAME=budi CH_SSH_PASSWORD=yes; set_password < /dev/null`;
    const opts = /** @type {const} */ ({ env: { PATH, NO_COLOR: "1", SP_PASSWD_STATUS: "NP" }, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], timeout: 60000 });
    // Ada terminal (pty dari script), stdin bukan terminal (seperti curl | sudo bash): passwd tetap dapat terminal.
    const withTty = spawnSync("script", ["-qec", `bash -c '${body}'`, "/dev/null"], opts);
    assert.equal(withTty.status, 0, withTty.stderr + withTty.stdout);
    assert.equal(fs.readFileSync(log, "utf8"), "passwd budi tty\n");
    fs.rmSync(log, { force: true });
    // Tanpa terminal sama sekali (setsid): berhenti, passwd tidak dijalankan.
    const noTty = spawnSync("setsid", ["-w", "bash", "-c", body], opts);
    assert.equal(noTty.status, 1, noTty.stderr + noTty.stdout);
    assert.match(noTty.stderr, /kata sandi budi belum dibuat/);
    assert.equal(fs.existsSync(log), false);
  });

  it("SUDO_USER tanpa password dan tanpa key: berhenti sebelum mengubah apa pun", () => {
    const state = path.join(tmp, "berhenti.state");
    const conf = path.join(tmp, "berhenti.conf");
    fs.rmSync(state, { force: true });
    const r = dryRun("bootstrap.sh", ["--yes"], env({
      SUDO_USER: "budi",
      SP_PASSWD_ENTRY: BUDI,
      SP_PASSWD_STATUS: "NP",
      SP_KEY_SOURCES: path.join(tmp, "tidak-ada-key"),
      SP_HAS_TTY: "1",
      SP_BOOTSTRAP_STATE: state,
      SP_BOOTSTRAP_CONF: conf,
    }));
    assert.equal(r.code, 1, r.err + r.out);
    assert.equal(
      r.err,
      "✗ pengguna budi tidak memiliki kata sandi maupun kunci SSH: setelah login root dinonaktifkan, Anda tidak dapat masuk lagi. Tambahkan kunci SSH atau buat kata sandi terlebih dahulu (sudo passwd budi)\n",
    );
    assert.ok(!r.out.includes("Langkah"), r.out);
    assert.ok(!r.err.includes("Terputus"), r.err);
    assert.equal(fs.existsSync(state), false);
    assert.equal(fs.existsSync(conf), false);
  });

  it("--user baru dengan SP_HAS_TTY=0: berhenti dengan pesan; SP_HAS_TTY=1: lolos", () => {
    const stop = dryRun("bootstrap.sh", ["--user", "budi"], env({ SP_PASSWD_STATUS: "none", SP_HAS_TTY: "0" }));
    assert.equal(stop.code, 1, stop.err + stop.out);
    assert.equal(stop.err, "✗ pengguna budi belum memiliki kata sandi dan tidak ada terminal untuk membuatnya: jalankan dari terminal, atau buat kata sandi terlebih dahulu (sudo passwd budi)\n");
    assert.ok(!stop.out.includes("Langkah"), stop.out);
    const ok = dryRun("bootstrap.sh", ["--user", "budi"], env({ SP_PASSWD_STATUS: "none", SP_HAS_TTY: "1" }));
    assert.equal(ok.code, 0, ok.err + ok.out);
    assert.match(planOf(ok.out), /^Pengguna budi \(sudo, kunci SSH\)$/m);
    // --user menang atas SUDO_USER, dan tetap butuh terminal untuk password.
    const named = dryRun("bootstrap.sh", ["--user", "budi"], env({ SUDO_USER: "ubuntu", SP_PASSWD_STATUS: "NP", SP_HAS_TTY: "0" }));
    assert.equal(named.code, 1, named.err + named.out);
    assert.match(named.err, /pengguna budi belum memiliki kata sandi dan tidak ada terminal/);
  });

  it("stdin bukan terminal: tidak ada menu dan tidak ada 'Lanjut?'", () => {
    // Seperti curl … | sudo bash: stdin pipa (di sini berisi "n"), /dev/tty ada.
    const r = dryRun("bootstrap.sh", ["--user", "budi"], env({ SP_PASSWD_STATUS: "none", SP_HAS_TTY: "1" }), "n\nn\n");
    assert.equal(r.code, 0, r.err + r.out);
    assert.ok(!r.out.includes("Lanjut?"), r.out);
    assert.ok(!r.out.includes("Bahasa untuk aplikasi") && !r.out.includes("Pengamanan") && !r.out.includes("(↑↓"), r.out);
    assert.ok(!(r.out + r.err).includes("dibatalkan"), r.out + r.err);
    assert.match(planOf(r.out), /^Pengguna budi/m);
  });

  it("root langsung tanpa --user: tidak ada langkah user; rencana menyebut login root tidak diubah", () => {
    const www = "www-data:x:33:33:www-data:/var/www:/usr/sbin/nologin";
    for (const extra of [{}, { SUDO_USER: "root" }, { SUDO_USER: "www-data", SP_PASSWD_ENTRY: www }]) {
      const label = JSON.stringify(extra);
      const r = dryRun("bootstrap.sh", [], env({ SP_PASSWD_STATUS: "NP", ...extra }));
      assert.equal(r.code, 0, label + r.err + r.out);
      const plan = planOf(r.out);
      assert.ok(!/^User /m.test(plan), label + plan);
      assert.match(plan, /^SSH: kata sandi atau kunci, login root tidak diubah$/m, label);
      assert.ok(!plan.includes("tanpa login root"), label + plan);
      const ssh = r.out.split("\n").find((l) => l.startsWith(kv("SSH", "")));
      assert.equal(ssh, kv("SSH", "kata sandi atau kunci SSH · login root tidak diubah"), label + r.out);
    }
    // --ssh-password no di root mode: hanya key root yang dihitung.
    const nokey = dryRun("bootstrap.sh", ["--ssh-password", "no"], env({ SP_ROOT_KEYS: path.join(tmp, "tidak-ada-key") }));
    assert.equal(nokey.code, 1, nokey.err + nokey.out);
    assert.match(nokey.err, /--ssh-password no memerlukan kunci SSH: tidak ada kunci di \/root\/\.ssh\/authorized_keys/);
    const withKey = dryRun("bootstrap.sh", ["--ssh-password", "no"], env());
    assert.equal(withKey.code, 0, withKey.err + withKey.out);
    assert.match(planOf(withKey.out), /^SSH: kunci saja, login root tidak diubah$/m);
    // --user root tetap ditolak.
    const root = dryRun("bootstrap.sh", ["--user", "root", "--yes"], env());
    assert.equal(root.code, 1);
    assert.match(root.err, /--user root tidak dapat digunakan/);
  });

  it("root mode + --ssh-password no + key root ada + PermitRootLogin no: berhenti sebelum mengubah apa pun", () => {
    const sshdSays = (/** @type {string} */ value) =>
      fakeBin(`sshd-T-${value}`, { swapon: "exit 0", sshd: `[ "$1" = -T ] && echo "permitrootlogin ${value}"\nexit 0` });
    const STOP = /--ssh-password no memerlukan kunci SSH yang dapat digunakan untuk login: login root melalui SSH sudah dinonaktifkan \(PermitRootLogin no\)/;
    const off = dryRun("bootstrap.sh", ["--ssh-password", "no"], env({ PATH: sshdSays("no") }));
    assert.equal(off.code, 1, off.err + off.out);
    assert.match(off.err, STOP);
    assert.ok(!off.out.includes("--- Langkah ---"), off.out);
    // sshd -T gagal (mis. /run/sshd belum ada): baris PermitRootLogin di 00-hardening.conf yang dipakai.
    const broken = fakeBin("sshd-broken", { swapon: "exit 0", sshd: "exit 255" });
    const conf = fixture("hardening-root-off.conf", "# Shiplite (bootstrap.sh)\nPermitRootLogin no\nPasswordAuthentication yes\n");
    const fromFile = dryRun("bootstrap.sh", ["--ssh-password", "no"], env({ PATH: broken, SP_SSHD_CONF: conf }));
    assert.equal(fromFile.code, 1, fromFile.err + fromFile.out);
    assert.match(fromFile.err, STOP);
    // Login root dengan key masih boleh: lolos.
    const allowed = dryRun("bootstrap.sh", ["--ssh-password", "no"], env({ PATH: sshdSays("prohibit-password") }));
    assert.equal(allowed.code, 0, allowed.err + allowed.out);
    // Tanpa --ssh-password (bootstrap.conf lama berisi no): PasswordAuthentication tidak diubah, jadi tidak berhenti.
    const saved = dryRun("bootstrap.sh", [], env({ PATH: sshdSays("no"), SP_BOOTSTRAP_CONF: fixture("conf-ssh-no", "CH_SSH_PASSWORD=no\n") }));
    assert.equal(saved.code, 0, saved.err + saved.out);
  });

  it("step_ssh root mode: 'PermitRootLogin no' lama dipertahankan; tanpa baris lama tidak ditulis", () => {
    const dir = path.join(tmp, "ssh-root-mode");
    fs.rmSync(dir, { recursive: true, force: true });
    fs.mkdirSync(dir);
    const conf = path.join(dir, "00-hardening.conf");
    const log = path.join(dir, "calls.log");
    const sshEnv = {
      PATH: fakeBin("ssh-root-mode", { sshd: "exit 0", systemctl: `echo "systemctl $*" >> "${log}"` }),
      SP_SSHD_CONF: conf,
      SP_SSHD_RUN_DIR: dir,
    };
    const run = (/** @type {string | null} */ before) => {
      fs.rmSync(conf, { force: true });
      if (before !== null) fs.writeFileSync(conf, before);
      const r = bootstrapFn("ROOT_MODE=1 USER_NAME=root CH_SSH_PASSWORD=yes; step_ssh", sshEnv);
      assert.equal(r.code, 0, r.err + r.out);
      return fs.readFileSync(conf, "utf8");
    };
    // Tanpa --ssh-password: PasswordAuthentication juga tidak diubah (baris lama disalin apa adanya).
    const kept = run("# Shiplite (bootstrap.sh)\nPermitRootLogin no\nPasswordAuthentication no\n");
    assert.equal(kept.match(/PermitRootLogin/gi)?.length, 1, kept);
    assert.match(kept, /^PermitRootLogin no$/m);
    assert.equal(kept.match(/PasswordAuthentication/gi)?.length, 1, kept);
    assert.match(kept, /^PasswordAuthentication no$/m);
    // Apa adanya (huruf, spasi, nilai lain); hanya baris sebelum blok Match.
    assert.match(run("  permitrootlogin prohibit-password\n"), /^ {2}permitrootlogin prohibit-password$/m);
    const match = run("PasswordAuthentication yes\nMatch User budi\n  PermitRootLogin no\n  PasswordAuthentication no\n");
    assert.ok(!/PermitRootLogin/i.test(match), match);
    assert.equal(match.match(/PasswordAuthentication/gi)?.length, 1, match);
    assert.match(match, /^PasswordAuthentication yes$/m);
    // Tanpa file lama: tidak ditulis sama sekali (sshd memakai pengaturan lain/bawaan).
    const fresh = run(null);
    assert.ok(!/PermitRootLogin/i.test(fresh), fresh);
    assert.ok(!/PasswordAuthentication/i.test(fresh), fresh);
    // Pilihan tersimpan "no" tanpa --ssh-password: baris lama disalin, key root tidak diperiksa (tidak ada yang berubah).
    fs.writeFileSync(conf, "PasswordAuthentication no\n");
    const saved = bootstrapFn("ROOT_MODE=1 USER_NAME=root CH_SSH_PASSWORD=no; step_ssh", { ...sshEnv, SP_ROOT_KEYS: path.join(dir, "tidak-ada-key") });
    assert.equal(saved.code, 0, saved.err + saved.out);
    assert.match(fs.readFileSync(conf, "utf8"), /^PasswordAuthentication no$/m);
    // Bukan root mode: tetap PermitRootLogin no.
    fs.rmSync(conf, { force: true });
    const normal = bootstrapFn("USER_NAME=budi CH_SSH_PASSWORD=yes; step_ssh", sshEnv);
    assert.equal(normal.code, 0, normal.err + normal.out);
    assert.match(fs.readFileSync(conf, "utf8"), /^PermitRootLogin no$/m);
  });

  it("step_ssh root mode: --ssh-password yang diberikan sendiri tetap ditulis (setelah lolos pemeriksaan awal)", () => {
    const dir = path.join(tmp, "ssh-root-explicit");
    fs.rmSync(dir, { recursive: true, force: true });
    fs.mkdirSync(dir);
    const conf = path.join(dir, "00-hardening.conf");
    const sshEnv = {
      PATH: fakeBin("ssh-root-explicit", { sshd: `[ "$1" = -T ] && echo "permitrootlogin prohibit-password"\nexit 0`, systemctl: "exit 0" }),
      SP_SSHD_CONF: conf,
      SP_SSHD_RUN_DIR: dir,
      SP_ROOT_KEYS: fixture("root-keys-explicit", KEY),
      SP_BOOTSTRAP_CONF: path.join(dir, "tidak-ada.conf"),
    };
    const run = (/** @type {string} */ value, /** @type {string} */ before) => {
      fs.writeFileSync(conf, before);
      const r = bootstrapFn(
        `ROOT_MODE=1 USER_NAME=root; sp_parse_args --ssh-password ${value}; sp_load_defaults
key_count="$(root_key_count)"; sp_preflight root 0 P "$key_count" "$(preflight_ssh_password)" 0 1 "$(root_login_state)"
step_ssh`,
        sshEnv,
      );
      assert.equal(r.code, 0, r.err + r.out);
      return fs.readFileSync(conf, "utf8");
    };
    const no = run("no", "# Shiplite (bootstrap.sh)\nPasswordAuthentication yes\n");
    assert.equal(no.match(/PasswordAuthentication/gi)?.length, 1, no);
    assert.match(no, /^PasswordAuthentication no$/m);
    assert.ok(!/PermitRootLogin/i.test(no), no);
    assert.match(run("yes", "PermitRootLogin prohibit-password\nPasswordAuthentication no\n"), /^PermitRootLogin prohibit-password\nPasswordAuthentication yes$/m);
  });

  it("menu pengamanan: PasswordAuthentication dianggap dipilih sendiri hanya kalau pilihannya diubah", () => {
    const pick = (/** @type {string} */ picked, /** @type {string} */ before) => {
      const r = bootstrapFn(
        `ui_multiselect() { printf -v "$1" '%s' "${picked}"; }
OPT_SSH_PASSWORD="" OPT_FIREWALL=yes OPT_FAIL2BAN=yes OPT_AUTO_UPDATES=yes USER_NAME=root CH_SSH_PASSWORD=${before}
ask_security
if ssh_password_chosen; then echo "dipilih $CH_SSH_PASSWORD"; else echo "tetap $CH_SSH_PASSWORD"; fi`,
        { SP_KEY_SOURCES: path.join(tmp, "tidak-ada-key") },
      );
      assert.equal(r.code, 0, r.err + r.out);
      return r.out.trim();
    };
    assert.equal(pick("", "yes"), "tetap yes");
    assert.equal(pick("ssh-key", "yes"), "dipilih no");
    assert.equal(pick("ssh-key", "no"), "tetap no");
    assert.equal(pick("", "no"), "dipilih yes");
  });

  /**
   * Jalankan run_steps dengan fungsi langkah palsu (mencatat nama ke CALLS) dan shiplite palsu.
   * @param {object} o
   * @param {string} o.name nama unik
   * @param {string} [o.state] isi awal file status (undefined = tidak ada)
   * @param {string} [o.vars] variabel tambahan sebelum plan_steps
   * @param {string} [o.fakes] definisi fungsi palsu tambahan (menimpa yang standar)
   * @param {string} [o.shiplite] isi shiplite palsu sesudah pencatatan argumen
   * @param {Record<string, string>} [o.env] environment tambahan (seperti `sudo VAR=nilai bash`)
   */
  const runSteps = (o) => {
    const dir = path.join(tmp, `run-${o.name}`);
    fs.rmSync(dir, { recursive: true, force: true });
    fs.mkdirSync(dir);
    const calls = path.join(dir, "calls");
    const state = path.join(dir, "bootstrap.state");
    if (o.state !== undefined) fs.writeFileSync(state, o.state);
    const shiplite = path.join(dir, "shiplite");
    const setupCode = 'echo "Buka https://203.0.113.10 — kode setup: ABCD-EFGH (berlaku 60 menit)"';
    fs.writeFileSync(shiplite, `#!/bin/sh
echo "$*" >> "${calls}"
${o.shiplite ?? `[ "$1" = panel-setup-code ] && ${setupCode}
exit 0`}
`, { mode: 0o755 });
    const fake = (/** @type {string} */ f) => `${f}() { echo ${f} >> "$CALLS_FILE"; }`;
    const script = [
      ...["step_update", "step_timezone", "step_user", "step_ssh", "step_fail2ban", "step_firewall", "step_auto_updates", "step_swap", "step_journald", "step_install"].map(fake),
      'set_password() { echo set_password >> "$CALLS_FILE"; }',
      o.fakes ?? "",
      "ui_init",
      "CH_RUNTIME=none CH_SWAP=none CH_SSH_PASSWORD=yes CH_FIREWALL=no CH_FAIL2BAN=no CH_AUTO_UPDATES=no CH_TIMEZONE=keep SWAP_ACTIVE=",
      "USER_NAME=budi START=$(date +%s)",
      o.vars ?? "",
      "plan_steps",
      "run_steps",
    ].join("\n");
    const r = bootstrapFn(script, {
      SP_BOOTSTRAP_STATE: state,
      SP_BOOTSTRAP_CONF: path.join(dir, "bootstrap.conf"),
      SP_SHIPLITE_BIN: shiplite,
      SP_LOG: path.join(dir, "setup.log"),
      CALLS_FILE: calls,
      ...o.env,
    });
    const read = (/** @type {string} */ f) => (fs.existsSync(f) ? fs.readFileSync(f, "utf8").trimEnd().split("\n") : null);
    return { ...r, calls: read(calls), state: read(state), stateFile: state };
  };

  it("file status: langkah tercatat dilewati dengan '(sudah)'; file dihapus setelah selesai", () => {
    const r = runSteps({ name: "lanjut", state: `${STATE_HEADER}\nstep_update\nstep_user\n` });
    assert.equal(r.code, 0, r.err + r.out);
    assert.match(r.out, /^==> Update sistem \(sudah\)$/m);
    assert.match(r.out, /^==> Pengguna budi \(sudo, kunci SSH\) \(sudah\)$/m);
    assert.deepEqual(r.calls, ["step_ssh", "step_journald", "step_install", "panel-deploy", "panel-setup-code"]);
    assert.equal(r.state, null, "file status dihapus setelah semua selesai");
    assert.ok(!r.err.includes("Terputus"), r.err);
    // Penutup: kode setup panel langkah 1, lalu uji SSH (ada user harian), reboot, dan Daftarkan app.
    // Sebelum kode setup (bisa menunggu tunnel atau sertifikat IP sampai 90 detik): layar tidak diam.
    assert.match(r.out, /^==> Kode setup panel\nmenunggu alamat panel \(maks 90 detik\)…$/m);
    const next = r.out.split("Langkah berikutnya\n")[1] ?? "";
    assert.match(next, /^ {2}1\. Buka https:\/\/203\.0\.113\.10 — kode setup: ABCD-EFGH \(berlaku 60 menit\)$/m);
    assert.match(next, /^ {2}2\. Dari terminal LAIN di komputer Anda, uji: ssh budi@<ip-server> {2}lalu {2}sudo -v$/m);
    assert.match(next, /^ {2}3\. .*dimulai ulang/m);
    assert.match(next, /^ {2}4\. Daftarkan aplikasi: sudo shiplite register <nama-aplikasi>$/m);
    assert.ok(!next.includes("Saran:"), next);

    // Semua tercatat (terputus saat menunggu kode setup): semua dilewati, kode setup tetap dicetak.
    const done = runSteps({ name: "semua", state: `${STATE_HEADER}\nstep_update\nstep_user\nstep_ssh\nstep_journald\nstep_install\nstep_panel\n` });
    assert.equal(done.code, 0, done.err + done.out);
    assert.match(done.out, /^==> Pasang Shiplite \(sudah\)$/m);
    assert.match(done.out, /^==> Panel \(sudah\)$/m);
    assert.deepEqual(done.calls, ["panel-setup-code"]);
    assert.equal(done.state, null);
  });

  it("file status dari versi paket lain (atau tanpa baris versi): dibuang dengan satu baris pemberitahuan, mulai dari awal", () => {
    for (const [name, state] of [
      ["versi-lain", "version=0.0.1\nstep_update\nstep_user\nstep_ssh\nstep_journald\nstep_install\n"],
      ["tanpa-versi", "step_update\nstep_user\nstep_ssh\nstep_journald\nstep_install\n"],
    ]) {
      const r = runSteps({ name, state });
      assert.equal(r.code, 0, r.err + r.out);
      const notices = r.out.split("\n").filter((l) => l.includes("dari versi lain"));
      assert.deepEqual(notices, ["! Catatan langkah bootstrap dari versi lain dibuang; semua langkah dijalankan dari awal."], r.out);
      assert.ok(!r.out.includes("(sudah)"), r.out);
      assert.deepEqual(r.calls, ["step_update", "step_user", "set_password", "step_ssh", "step_journald", "step_install", "panel-deploy", "panel-setup-code"]);
      assert.equal(r.state, null);
    }
    // Terputus lagi: file status baru diawali versi paket ini.
    const cut = runSteps({ name: "versi-baru", state: "version=0.0.1\nstep_update\n", fakes: 'step_ssh() { return 3; }' });
    assert.notEqual(cut.code, 0, cut.out);
    assert.deepEqual(cut.state, [STATE_HEADER, "step_update", "step_user"]);
  });

  it("file status: langkah dicatat hanya setelah berhasil; gagal = 'Terputus.' dan langkah berikutnya tidak jalan", () => {
    const failed = runSteps({ name: "gagal", fakes: 'step_journald() { echo step_journald >> "$CALLS_FILE"; return 3; }' });
    assert.notEqual(failed.code, 0, failed.out);
    assert.deepEqual(failed.state, [STATE_HEADER, "step_update", "step_user", "step_ssh"]);
    assert.ok(!failed.calls?.includes("step_install"), String(failed.calls));
    assert.ok(failed.err.includes("Terputus. Jalankan lagi perintah yang sama untuk melanjutkan.\n"), failed.err);

    // Password gagal dibuat: step_user belum tercatat, jadi diulang (dan password ditanya lagi) saat dilanjutkan.
    const pw = runSteps({ name: "password", fakes: "set_password() { return 1; }" });
    assert.notEqual(pw.code, 0, pw.out);
    assert.deepEqual(pw.state, [STATE_HEADER, "step_update"]);
    assert.ok(pw.err.includes("Terputus. Jalankan lagi perintah yang sama untuk melanjutkan."), pw.err);

    // install.sh gagal: install belum tercatat, panel tidak dipasang.
    const inst = runSteps({ name: "install", fakes: "step_install() { return 1; }" });
    assert.notEqual(inst.code, 0, inst.out);
    assert.deepEqual(inst.state, [STATE_HEADER, "step_update", "step_user", "step_ssh", "step_journald"]);
    assert.ok(!inst.calls?.includes("panel-deploy"), String(inst.calls));
    assert.ok(inst.err.includes("Terputus."), inst.err);
  });

  it("Panel gagal: peringatan dengan baris terakhir, bootstrap tetap selesai tanpa kode setup", () => {
    const r = runSteps({ name: "panel-gagal", shiplite: '[ "$1" = panel-deploy ] && { echo "Unduh bundle"; echo "✗ bundle panel tidak ada di paket ini" >&2; exit 1; }\nexit 0' });
    assert.equal(r.code, 0, r.err + r.out);
    assert.match(r.out, /^! Panel gagal dipasang: bundle panel tidak ada di paket ini\. Ulangi: sudo shiplite panel-deploy$/m);
    assert.deepEqual(r.calls, ["step_update", "step_user", "set_password", "step_ssh", "step_journald", "step_install", "panel-deploy"]);
    assert.equal(r.state, null);
    assert.ok(!r.out.includes("kode setup"), r.out);
    assert.ok(!r.err.includes("Terputus"), r.err);
    assert.match(r.out.split("Langkah berikutnya\n")[1] ?? "", /^ {2}1\. Dari terminal LAIN/m);
  });

  it("root mode: tanpa langkah user dan password; penutup menyarankan user harian, tanpa uji SSH", () => {
    const r = runSteps({ name: "root", vars: "ROOT_MODE=1 USER_NAME=root" });
    assert.equal(r.code, 0, r.err + r.out);
    assert.deepEqual(r.calls, ["step_update", "step_ssh", "step_journald", "step_install", "panel-deploy", "panel-setup-code"]);
    const next = r.out.split("Langkah berikutnya\n")[1] ?? "";
    assert.match(next, /^ {2}1\. Buka https:\/\/203\.0\.113\.10/m);
    assert.ok(
      next.includes("Saran: buat pengguna untuk login harian dan nonaktifkan login root: curl -fsSL https://github.com/dodi345/shiplite/releases/latest/download/shiplite-install.sh | sudo bash -s -- bootstrap --user <nama>"),
      next,
    );
    assert.ok(!next.includes("ssh "), next);
    assert.match(next, /Daftarkan aplikasi: sudo shiplite register <nama-aplikasi>$/m);
  });

  it("pintu tunnel: empat baris panel-setup-code tampil utuh sebagai langkah 1", () => {
    const lines = [
      "Panel      https://kata-acak-contoh.trycloudflare.com",
      "Kode setup ABCD-EFGH (berlaku 60 menit)",
      "Alamat ini dapat berubah. Lihat alamat terbaru: sudo shiplite panel-url",
      "Cadangan   ssh -L 4600:127.0.0.1:4600 budi@203.0.113.10, lalu buka http://localhost:4600",
    ];
    const r = runSteps({ name: "tunnel", shiplite: `[ "$1" = panel-setup-code ] && cat <<'X'\n${lines.join("\n")}\nX\nexit 0` });
    assert.equal(r.code, 0, r.err + r.out);
    const next = (r.out.split("Langkah berikutnya\n")[1] ?? "").split("\n");
    assert.deepEqual(next.slice(0, 4), [`  1. ${lines[0]}`, ...lines.slice(1).map((l) => `     ${l}`)]);
    assert.match(next[4] ?? "", /^ {2}2\. Dari terminal LAIN/);
  });

  it("SHIPLITE_PANEL_TUNNEL=off dari environment sampai ke panel-deploy", () => {
    const r = runSteps({
      name: "tunnel-off",
      env: { SHIPLITE_PANEL_TUNNEL: "off" },
      shiplite: '[ "$1" = panel-deploy ] && echo "tunnel=$SHIPLITE_PANEL_TUNNEL" >> "$CALLS_FILE"\nexit 0',
    });
    assert.equal(r.code, 0, r.err + r.out);
    assert.ok(r.calls?.includes("tunnel=off"), String(r.calls));
  });

  it("dry-run memuat shiplite panel-deploy dan shiplite panel-setup-code", () => {
    const r = dryRun("bootstrap.sh", ["--user", "budi", "--runtime", "none"], env());
    assert.equal(r.code, 0, r.err + r.out);
    assert.deepEqual(r.out.trimEnd().split("\n").slice(-3), ["install.sh --runtime none", "shiplite panel-deploy", "shiplite panel-setup-code"]);
    // Langkah yang sudah tercatat ditandai di rencana.
    const state = fixture("dry.state", `${STATE_HEADER}\nstep_update\nstep_install\n`);
    const resumed = dryRun("bootstrap.sh", ["--user", "budi", "--runtime", "none"], env({ SP_BOOTSTRAP_STATE: state }));
    assert.equal(resumed.code, 0, resumed.err + resumed.out);
    const plan = planOf(resumed.out);
    assert.match(plan, /^Update sistem \(sudah\)$/m);
    assert.match(plan, /^install\.sh --runtime none \(sudah\)$/m);
    assert.match(plan, /^shiplite panel-deploy$/m);
  });
});

describe("apt-get menunggu kunci dpkg (VPS baru: unattended-upgrades/cloud-init masih jalan)", () => {
  const LOCK = "-o DPkg::Lock::Timeout=600";

  it("setiap apt-get yang dijalankan step_update (bootstrap) dan step_dbus (install) memakai DPkg::Lock::Timeout=600", () => {
    const log = path.join(tmp, "apt-calls.log");
    fs.rmSync(log, { force: true });
    const PATH = fakeBin("apt-lock", { "apt-get": `echo "$*" >> "${log}"`, dpkg: "exit 1", systemctl: "exit 0" });
    const boot = bootstrapFn("step_update", { PATH });
    assert.equal(boot.code, 0, boot.err + boot.out);
    const inst = installFn("step_dbus", { PATH });
    assert.equal(inst.code, 0, inst.err + inst.out);
    const calls = fs.readFileSync(log, "utf8").trimEnd().split("\n");
    assert.equal(calls.length, 5, calls.join("\n"));
    assert.deepEqual(calls.filter((c) => !c.includes(LOCK)), [], calls.join("\n"));
  });

  it("semua baris apt-get di bootstrap.sh dan install.sh memakai DPkg::Lock::Timeout=600", () => {
    for (const script of ["bootstrap.sh", "install.sh"]) {
      const lines = fs
        .readFileSync(path.join(SETUP, script), "utf8")
        .split("\n")
        .filter((l) => /\bapt-get\b/.test(l) && !l.trimStart().startsWith("#"));
      assert.ok(lines.length >= 3, script);
      assert.deepEqual(lines.filter((l) => !l.includes(LOCK)), [], script);
    }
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
    assert.match(first.out, /^! 1 kunci dengan command=/m);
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
    assert.match(r.err, /port 80\/443 dipakai nginx; Shiplite memerlukan server khusus \(lihat README\)/);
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
    timeout: 60000,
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
    assert.equal(paths.adminSocket, "/run/shiplite/admin.sock");
  });

  it("choices.sh men-source paths.sh: bootstrap.conf bawaan di /etc/shiplite", () => {
    assert.equal(sh('echo "$SL_ETC"').out, "/etc/shiplite\n");
  });

  it("install.sh memasang perintah shiplite, shiplite-deploy, shiplite-deploy-ssh, shiplite-agent, shiplite-job, dan alias app → shiplite", () => {
    const links = cliLinks();
    assert.deepEqual(links, [
      "-sfn /usr/local/lib/shiplite/bin/shiplite /usr/local/bin/shiplite",
      "-sfn /usr/local/lib/shiplite/bin/shiplite-deploy /usr/local/bin/shiplite-deploy",
      "-sfn /usr/local/lib/shiplite/bin/shiplite-deploy-ssh /usr/local/bin/shiplite-deploy-ssh",
      "-sfn /usr/local/lib/shiplite/bin/shiplite-agent /usr/local/bin/shiplite-agent",
      "-sfn /usr/local/lib/shiplite/bin/shiplite-job /usr/local/bin/shiplite-job",
      "-sfn /usr/local/bin/shiplite /usr/local/bin/app",
    ]);
    for (const cmd of ["shiplite", "shiplite-deploy", "shiplite-deploy-ssh", "shiplite-agent", "shiplite-job"]) {
      assert.ok(fs.statSync(path.resolve(import.meta.dirname, "../bin", cmd)).mode & 0o100, `bin/${cmd} harus ada dan dapat dijalankan`);
    }
  });

  it("pekerjaan panel: pelaksana di paths.jobBin, folder catatan paths.jobs dibuat 700", () => {
    const paths = platformPaths();
    assert.ok(cliLinks().includes(`-sfn ${paths.libDir}/bin/shiplite-job ${paths.jobBin}`));
    const log = path.join(tmp, "agent-install.log");
    fs.rmSync(log, { force: true });
    const PATH = fakeBin("agent-step", { getent: "exit 0", systemctl: "exit 0", install: `echo "$*" >> "${log}"` });
    const r = installFn("step_agent", { PATH });
    assert.equal(r.code, 0, r.err + r.out);
    assert.ok(fs.readFileSync(log, "utf8").split("\n").includes(`-d -m 700 ${path.dirname(paths.jobs)} ${paths.jobs}`));
  });

  it("step_agent: grup dan unit kedua socket; hanya socket yang di-restart, tidak ada app yang masuk grup admin", () => {
    const log = path.join(tmp, "agent-units.log");
    fs.rmSync(log, { force: true });
    const note = (/** @type {string} */ cmd) => `echo "${cmd} $*" >> "${log}"`;
    // Server 0.3: grup lama sudah ada, grup admin belum.
    const PATH = fakeBin("agent-units", { getent: '[ "$2" = platform-agent ]', groupadd: note("groupadd"), usermod: note("usermod"), systemctl: note("systemctl"), install: note("install") });
    const r = installFn("step_agent", { PATH });
    assert.equal(r.code, 0, r.err + r.out);
    const lines = fs.readFileSync(log, "utf8").trimEnd().split("\n");
    assert.deepEqual(lines.filter((l) => /^(groupadd|usermod)/.test(l)), ["groupadd --system platform-admin"]);
    for (const unit of ["shiplite-agent.socket", "shiplite-agent@.service", "shiplite-admin.socket", "shiplite-admin@.service"]) {
      assert.ok(lines.some((l) => l.startsWith("install -m 644 ") && l.endsWith(`/systemd/${unit} /etc/systemd/system/${unit}`)), unit);
    }
    assert.deepEqual(lines.filter((l) => l.startsWith("systemctl")), [
      "systemctl daemon-reload",
      "systemctl enable --quiet shiplite-agent.socket shiplite-admin.socket",
      "systemctl restart shiplite-agent.socket shiplite-admin.socket",
    ]);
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

describe("install.sh step_cloudflared", () => {
  const FAILED = "! cloudflared gagal dipasang; akses panel melalui tunnel belum tersedia. Ulangi nanti dengan installer yang sama.";
  /** PATH berisi perintah palsu + alat dasar saja: cloudflared milik mesin test tidak boleh terlihat. */
  const TOOLS = ["bash", "sh", "dirname", "cat", "chmod", "mv", "rm"];

  /**
   * Jalankan step_cloudflared dengan akar palsu (SP_APT_ROOT).
   * @param {object} o
   * @param {string} o.name nama unik
   * @param {Record<string, string>} [o.fakes] perintah palsu yang menimpa bawaan (semua berhasil)
   * @param {Record<string, string>} [o.files] file yang sudah ada di server (relatif ke akar)
   */
  const run = (o) => {
    const root = path.join(tmp, `cf-${o.name}`);
    fs.rmSync(root, { recursive: true, force: true });
    for (const dir of ["usr/share/keyrings", "etc/apt/sources.list.d", "usr/bin"]) fs.mkdirSync(path.join(root, dir), { recursive: true });
    for (const [rel, content] of Object.entries(o.files ?? {})) fs.writeFileSync(path.join(root, rel), content, { mode: 0o755 });
    const log = path.join(root, "calls");
    const bin = (fakeBin(`cf-${o.name}`, {
      // curl palsu: menulis ke argumen sesudah -o (juga saat gagal, seperti unduhan yang putus di tengah).
      curl: `echo "curl $*" >> "${log}"\nwhile [ $# -gt 0 ]; do if [ "$1" = -o ]; then echo KUNCI > "$2"; fi; shift; done`,
      "apt-get": `echo "apt-get $*" >> "${log}"`,
      ...o.fakes,
    }).split(":")[0] ?? "");
    for (const tool of TOOLS) {
      const real = (process.env.PATH ?? "").split(":").map((d) => path.join(d, tool)).find((f) => fs.existsSync(f));
      assert.ok(real, tool);
      fs.rmSync(path.join(bin, tool), { force: true });
      fs.symlinkSync(real, path.join(bin, tool));
    }
    const r = installFn("step_cloudflared; echo LANJUT", { PATH: bin, SP_APT_ROOT: root });
    const calls = fs.existsSync(log) ? fs.readFileSync(log, "utf8").trimEnd().split("\n") : [];
    const apt = [...fs.readdirSync(path.join(root, "usr/share/keyrings")), ...fs.readdirSync(path.join(root, "etc/apt/sources.list.d"))];
    return { ...r, root, calls, apt };
  };
  const KEYRING = "usr/share/keyrings/cloudflare-public-v2.gpg";
  const LIST = "etc/apt/sources.list.d/cloudflared.list";

  it("sudah terpasang: tidak mengunduh, tidak menyentuh apt", () => {
    const version = "#!/bin/sh\necho cloudflared version 2026.12.2\n";
    const r = run({ name: "ada", fakes: { cloudflared: "echo cloudflared version 2026.12.2" }, files: { "usr/bin/cloudflared": version } });
    assert.equal(r.code, 0, r.err + r.out);
    assert.equal(r.out, "cloudflared version 2026.12.2\nLANJUT\n");
    assert.deepEqual(r.calls, []);
    assert.deepEqual(r.apt, []);
  });

  it("terpasang sendiri di tempat lain: dibiarkan, dengan peringatan (unit memakai /usr/bin/cloudflared)", () => {
    const r = run({ name: "lain", fakes: { cloudflared: "echo cloudflared version 2026.12.2" } });
    assert.equal(r.code, 0, r.err + r.out);
    assert.match(r.out, /^! cloudflared ada di .*\/cloudflared, bukan \/usr\/bin\/cloudflared; akses panel melalui tunnel belum tersedia\.$/m);
    assert.deepEqual(r.calls, []);
    assert.deepEqual(r.apt, []);
  });

  it("berhasil: kunci diunduh dengan batas waktu, repo memakai signed-by, lalu apt-get update dan install", () => {
    const r = run({ name: "baru" });
    assert.equal(r.code, 0, r.err + r.out);
    assert.ok(!r.out.includes("! "), r.out);
    assert.equal(fs.readFileSync(path.join(r.root, LIST), "utf8"), `deb [signed-by=${r.root}/${KEYRING}] https://pkg.cloudflare.com/cloudflared any main\n`);
    assert.equal(fs.readFileSync(path.join(r.root, KEYRING), "utf8"), "KUNCI\n");
    for (const rel of [KEYRING, LIST]) assert.equal(fs.statSync(path.join(r.root, rel)).mode & 0o777, 0o644, rel);
    assert.equal(r.calls.length, 3, r.calls.join("\n"));
    assert.match(r.calls[0] ?? "", /^curl .*--max-time \d+ .*https:\/\/pkg\.cloudflare\.com\/cloudflare-public-v2\.gpg$/);
    assert.match(r.calls[1] ?? "", /^apt-get -o DPkg::Lock::Timeout=600 update/);
    assert.match(r.calls[2] ?? "", /^apt-get -o DPkg::Lock::Timeout=600 .*install cloudflared$/);
    assert.deepEqual(r.apt, ["cloudflare-public-v2.gpg", "cloudflared.list"]);
  });

  it("unduh kunci, apt-get update, atau apt-get install gagal: peringatan, exit 0, sources dan keyring dihapus lagi", () => {
    const cases = {
      curl: { curl: 'while [ $# -gt 0 ]; do if [ "$1" = -o ]; then echo SEBAGIAN > "$2"; fi; shift; done\nexit 28' },
      update: { "apt-get": 'case "$*" in *update*) exit 100 ;; esac' },
      install: { "apt-get": 'case "$*" in *install*) exit 100 ;; esac' },
    };
    for (const [name, fakes] of Object.entries(cases)) {
      const r = run({ name: `gagal-${name}`, fakes });
      assert.equal(r.code, 0, `${name}: ${r.err}${r.out}`);
      assert.deepEqual(r.out.trimEnd().split("\n"), [FAILED, "LANJUT"], name);
      assert.deepEqual(r.apt, [], name);
    }
    // Kunci gagal diunduh: apt tidak dijalankan.
    assert.deepEqual(run({ name: "tanpa-kunci", fakes: { curl: "exit 6" } }).calls, []);
  });

  it("repo cloudflared milik pemilik server dipakai apa adanya dan tidak dihapus saat gagal", () => {
    const files = { [KEYRING]: "KUNCI PEMILIK\n", [LIST]: "# milik pemilik\n" };
    const r = run({ name: "repo-ada", fakes: { "apt-get": "exit 100" }, files });
    assert.equal(r.code, 0, r.err + r.out);
    assert.ok(r.out.includes(FAILED), r.out);
    for (const [rel, content] of Object.entries(files)) assert.equal(fs.readFileSync(path.join(r.root, rel), "utf8"), content, rel);
  });

  it("dry-run: langkah 'cloudflared (tunnel panel)' tepat sesudah Node.js", () => {
    const PATH = fakeBin("ss-cf", { ss: "exit 0" });
    const r = dryRun("install.sh", [], { PATH, SP_SETUP_JSON: path.join(tmp, "tidak-ada.json"), SP_LOG: path.join(tmp, "cf-dry.log"), NO_COLOR: "1" });
    assert.equal(r.code, 0, r.err + r.out);
    const lines = planOf(r.out).split("\n");
    const at = lines.indexOf("cloudflared (tunnel panel)");
    assert.ok(at > 0, r.out);
    assert.match(lines[at - 1] ?? "", /^Node\.js 24/);
    // Label dan fungsi langkah berpasangan menurut urutan.
    const pair = installFn('for i in "${!STEP_LABELS[@]}"; do echo "${STEP_LABELS[i]}=${STEP_FUNCS[i]}"; done; echo "${#STEP_LABELS[@]} ${#STEP_FUNCS[@]}"', {});
    assert.match(pair.out, /^cloudflared \(tunnel panel\)=step_cloudflared$/m);
    assert.match(pair.out, /^14 14$/m);
    // An invalid Caddy configuration stops the update before the engine and the units are replaced.
    assert.match(pair.out, /=step_caddy\n[^\n]*=step_caddy_check\n[^]*=step_cli\n/);
  });
});

describe("install.sh step_security_updates", () => {
  const FILE = "etc/apt/apt.conf.d/52shiplite-upgrades";
  const CONTENT =
    'Unattended-Upgrade::Allowed-Origins:: "${distro_id}:${distro_codename}-security";\nUnattended-Upgrade::Allowed-Origins:: "deb.sury.org:${distro_codename}";\n';
  const ON = 'APT::Periodic::Unattended-Upgrade "1";';

  /**
   * @param {string} name
   * @param {{ dump?: string, status?: string, existing?: string }} [o] dump: body of the fake apt-config
   */
  const server = (name, { dump = `echo '${ON}'`, status = "echo installed", existing } = {}) => {
    const root = path.join(tmp, `upg-${name}`);
    fs.rmSync(root, { recursive: true, force: true });
    fs.mkdirSync(path.join(root, "etc/apt/apt.conf.d"), { recursive: true });
    const file = path.join(root, FILE);
    if (existing !== undefined) fs.writeFileSync(file, existing);
    const PATH = fakeBin(`upg-${name}`, { "apt-config": dump, "dpkg-query": status });
    const run = () => installFn("step_security_updates", { PATH, SP_APT_ROOT: root });
    return { file, run, read: () => (fs.existsSync(file) ? fs.readFileSync(file, "utf8") : null) };
  };

  it("automatic updates on: security archive and deb.sury.org are added, 644; the second run changes nothing", () => {
    const s = server("on");
    const first = s.run();
    assert.equal(first.code, 0, first.err + first.out);
    assert.equal(s.read(), CONTENT);
    assert.equal(fs.statSync(s.file).mode & 0o777, 0o644);
    fs.utimesSync(s.file, 1000, 1000);
    const second = s.run();
    assert.equal(second.code, 0, second.err + second.out);
    assert.equal(s.read(), CONTENT);
    assert.equal(fs.statSync(s.file).mtimeMs, 1_000_000);
  });

  it("an interval such as 7, 1d, or always is on too", () => {
    for (const value of ["7", "1d", "always"]) {
      const s = server(`on-${value}`, { dump: `echo 'APT::Periodic::Unattended-Upgrade "${value}";'\necho 'APT::Periodic::Enable "1";'` });
      const r = s.run();
      assert.equal(r.code, 0, r.err + r.out);
      assert.equal(s.read(), CONTENT, value);
    }
  });

  it("off, package not installed, or apt-config failing: nothing is written and nothing is removed", () => {
    const cases = {
      zero: { dump: `echo 'APT::Periodic::Unattended-Upgrade "0";'` },
      empty: { dump: `echo 'APT::Periodic::Unattended-Upgrade "";'` },
      disabled: { dump: `echo '${ON}'\necho 'APT::Periodic::Enable "0";'` },
      unset: { dump: `echo 'APT::Periodic::Update-Package-Lists "1";'` },
      removed: { status: "echo config-files" },
      unknown: { status: "exit 1" },
      broken: { dump: `echo '${ON}'; exit 100` },
    };
    for (const [name, options] of Object.entries(cases)) {
      const s = server(name, options);
      const r = s.run();
      assert.equal(r.code, 0, `${name}: ${r.err}${r.out}`);
      assert.equal(s.read(), null, name);
      const kept = server(`${name}-kept`, { ...options, existing: "# lama\n" });
      assert.equal(kept.run().code, 0, name);
      assert.equal(kept.read(), "# lama\n", name);
    }
  });

  it("is a step of the installer", () => {
    const pair = installFn('for i in "${!STEP_LABELS[@]}"; do echo "${STEP_LABELS[i]}=${STEP_FUNCS[i]}"; done', {});
    assert.match(pair.out, /^Pembaruan keamanan otomatis=step_security_updates$/m);
  });
});

describe("install.sh step_units", () => {
  it("unit tunnel dan baris login SSH dipasang; tunnel tidak dinyalakan atau di-restart (alamatnya akan berganti)", () => {
    const log = path.join(tmp, "units.log");
    fs.rmSync(log, { force: true });
    const record = (/** @type {string} */ cmd) => `echo "${cmd} $*" >> "${log}"`;
    const r = installFn("step_units", { PATH: fakeBin("units", { install: record("install"), systemctl: record("systemctl") }) });
    assert.equal(r.code, 0, r.err + r.out);
    const calls = fs.readFileSync(log, "utf8").trimEnd().split("\n");
    const engine = path.resolve(SETUP, "..");
    assert.ok(calls.includes(`install -m 644 ${engine}/systemd/shiplite-tunnel.service /etc/systemd/system/shiplite-tunnel.service`), calls.join("\n"));
    assert.ok(calls.includes(`install -D -m 755 ${engine}/setup/motd/60-shiplite-panel /etc/update-motd.d/60-shiplite-panel`), calls.join("\n"));
    assert.deepEqual(calls.filter((c) => c.startsWith("systemctl")), ["systemctl daemon-reload"]);
    assert.equal(calls.at(-1), "systemctl daemon-reload", "daemon-reload sesudah semua unit dipasang");
  });

  it("the slices of the spaces are written after the units; a failure is a warning, not the end of the update", () => {
    const log = path.join(tmp, "units-sync.log");
    const PATH = fakeBin("units-sync", { install: "exit 0", systemctl: `echo "systemctl $*" >> "${log}"`, "fake-shiplite": `echo "shiplite $*" >> "${log}"; exit "\${SYNC_EXIT:-0}"` });
    const run = (/** @type {string} */ exit) => {
      fs.rmSync(log, { force: true });
      const r = installFn("step_units", { PATH, SP_SHIPLITE_BIN: "fake-shiplite", SP_CADDY_ROOT: path.join(tmp, "belum-ada"), SYNC_EXIT: exit });
      assert.equal(r.code, 0, r.err + r.out);
      assert.deepEqual(fs.readFileSync(log, "utf8").trimEnd().split("\n"), ["systemctl daemon-reload", "shiplite space sync"]);
      return r.out;
    };
    assert.doesNotMatch(run("0"), /^!/m);
    assert.match(run("1"), /^! .*sudo shiplite space sync$/m);
  });

  it("state.json yang sudah ada hanya untuk root; symlink tidak diikuti", () => {
    const root = path.join(tmp, "state-lama");
    const put = (/** @type {string} */ rel) => {
      fs.mkdirSync(path.dirname(path.join(root, rel)), { recursive: true });
      fs.writeFileSync(path.join(root, rel), "{}", { mode: 0o644 });
    };
    for (const rel of ["srv/apps/words/state.json", "srv/apps/words/app.json", "luar"]) put(rel);
    fs.mkdirSync(path.join(root, "srv/apps/lain"));
    fs.symlinkSync(path.join(root, "luar"), path.join(root, "srv/apps/lain/state.json"));
    fs.mkdirSync(path.join(root, "srv/apps/baru"));
    const PATH = fakeBin("units-state", { install: "exit 0", systemctl: "exit 0" });
    const r = installFn("step_units", { PATH, SP_CADDY_ROOT: root });
    assert.equal(r.code, 0, r.err + r.out);
    const mode = (/** @type {string} */ rel) => fs.statSync(path.join(root, rel)).mode & 0o777;
    assert.deepEqual(["srv/apps/words/state.json", "srv/apps/words/app.json", "luar"].map(mode), [0o600, 0o644, 0o644]);
    // Server baru: belum ada /srv/apps.
    assert.equal(installFn("step_units", { PATH, SP_CADDY_ROOT: path.join(tmp, "belum-ada") }).code, 0);
  });

  it("a PostgreSQL that Shiplite installed gets the drop-in against OOM kills at an update, without a restart; no other one", () => {
    const MARKER = "etc/postgresql/16/main/conf.d/shiplite.conf";
    const DROP_IN = "etc/systemd/system/postgresql@16-main.service.d/10-shiplite.conf";
    const log = path.join(tmp, "units-pg.log");
    /** @param {string} name @param {string | null} marker */
    const update = (name, marker) => {
      const root = path.join(tmp, `pg-${name}`);
      fs.mkdirSync(path.dirname(path.join(root, MARKER)), { recursive: true });
      if (marker !== null) fs.writeFileSync(path.join(root, MARKER), marker);
      fs.rmSync(log, { force: true });
      // The units of Shiplite itself go to fixed places.
      const install = `case "$*" in *postgresql*) echo "install" >> "${log}"; exec /usr/bin/install "$@";; esac`;
      const r = installFn("step_units", { PATH: fakeBin(`units-pg-${name}`, { install, systemctl: `echo "systemctl $*" >> "${log}"` }), SP_CADDY_ROOT: root });
      assert.equal(r.code, 0, r.err + r.out);
      const file = path.join(root, DROP_IN);
      return { text: fs.existsSync(file) ? fs.readFileSync(file, "utf8") : null, calls: fs.readFileSync(log, "utf8").trimEnd().split("\n") };
    };
    const complete = "listen_addresses = 'localhost'\n# shiplite: installation complete\n";
    const template = fs.readFileSync(path.resolve(SETUP, "../templates/postgresql-shiplite.conf"), "utf8");
    assert.deepEqual(update("ours", complete), { text: template, calls: ["install", "systemctl daemon-reload"] });
    for (const [name, marker] of /** @type {[string, string | null][]} */ ([["none", null], ["half", "listen_addresses = 'localhost'\n"], ["edited", `${complete}port = 1\n`]])) {
      assert.deepEqual(update(name, marker), { text: null, calls: ["systemctl daemon-reload"] }, name);
    }
  });

  it("a repository of PostgreSQL that an earlier version or a cut off installation left is looked at; without it nothing runs", () => {
    const log = path.join(tmp, "units-tools.log");
    const run = (/** @type {boolean} */ there, exit = "0") => {
      const root = fs.mkdtempSync(path.join(tmp, "tools-"));
      fs.mkdirSync(path.join(root, "etc/apt/sources.list.d"), { recursive: true });
      if (there) fs.writeFileSync(path.join(root, "etc/apt/sources.list.d/shiplite-postgresql.sources"), "");
      fs.rmSync(log, { force: true });
      const PATH = fakeBin("units-tools", { install: "exit 0", systemctl: "exit 0", "fake-shiplite": `echo "$*" >> "${log}"; if [ "$1" = db ]; then exit "$CLEAN_EXIT"; fi` });
      const r = installFn("step_units", { PATH, SP_SHIPLITE_BIN: "fake-shiplite", SP_CADDY_ROOT: root, SP_APT_ROOT: root, CLEAN_EXIT: exit });
      assert.equal(r.code, 0, r.err + r.out);
      return { calls: fs.readFileSync(log, "utf8").trimEnd().split("\n"), out: r.out };
    };
    assert.deepEqual(run(false).calls, ["space sync"]);
    assert.deepEqual(run(true).calls, ["space sync", "db tools clean"]);
    assert.match(run(true, "1").out, /^! .*sudo shiplite db tools clean$/m);
  });

  it("install.sh tidak pernah menyebut unit tunnel di perintah systemctl", () => {
    const lines = fs.readFileSync(path.join(SETUP, "install.sh"), "utf8").split("\n");
    assert.deepEqual(lines.filter((l) => l.includes("systemctl") && l.includes("tunnel")), []);
  });
});

describe("motd/60-shiplite-panel (baris login SSH)", () => {
  const MOTD = path.join(SETUP, "motd", "60-shiplite-panel");
  /** @param {string} bin SP_SHIPLITE_BIN */
  const motd = (bin) => {
    // Jam monoton: Date.now() bisa melompat (penyesuaian jam WSL2/NTP).
    const started = performance.now();
    // Seperti pam_motd: environment hampir kosong.
    const r = spawnSync("sh", [MOTD], { env: { PATH: "/usr/sbin:/usr/bin:/sbin:/bin", SP_SHIPLITE_BIN: bin }, encoding: "utf8", timeout: 60000 });
    return { code: r.status, out: r.stdout, err: r.stderr, ms: performance.now() - started };
  };
  /** @param {string} name @param {string} body */
  const fake = (name, body) => {
    const file = path.join(tmp, `motd ${name}`); // spasi: path harus dikutip
    fs.writeFileSync(file, `#!/bin/sh\n${body}\n`, { mode: 0o755 });
    return file;
  };

  it("mencetak keluaran `shiplite panel-url --motd`", () => {
    const r = motd(fake("ok", 'echo "Panel: $*"'));
    assert.deepEqual([r.code, r.out, r.err], [0, "Panel: panel-url --motd\n", ""]);
  });

  it("shiplite tidak ada, gagal, atau menggantung: tidak mencetak apa pun, exit 0, paling lama 5 detik", () => {
    for (const bin of [path.join(tmp, "motd-tidak-ada"), fake("gagal", "echo rusak >&2; exit 1"), fake("gantung", "sleep 30; echo terlambat")]) {
      const r = motd(bin);
      assert.deepEqual([r.code, r.out, r.err], [0, "", ""], bin);
      assert.ok(r.ms <= 5000, `${bin}: ${r.ms} ms`);
    }
  });

  it("bawaan: path tetap /usr/local/bin/shiplite; file bisa dijalankan", () => {
    assert.ok(fs.readFileSync(MOTD, "utf8").includes("/usr/local/bin/shiplite"));
    assert.equal(fs.statSync(MOTD).mode & 0o111, 0o111);
  });
});

describe("install.sh step_caddy_config", () => {
  const BASE = path.resolve(import.meta.dirname, "../caddy/Caddyfile");
  const DROP_IN = "etc/systemd/system/caddy.service.d/10-shiplite.conf";
  /**
   * Jalankan step_caddy_config dengan akar palsu (SP_CADDY_ROOT); install, cp, mv, cmp sungguhan.
   * @param {object} o
   * @param {string} o.name nama unik
   * @param {string} [o.caddyfile] Caddyfile yang sudah ada di server
   * @param {boolean} [o.socket] Caddy yang jalan sudah punya socket admin
   * @param {string} [o.validate] isi perintah caddy palsu
   * @param {string} [o.step] the step to run
   * @param {Record<string, string>} [o.globals] files in global.d/
   */
  const run = async (o) => {
    const root = path.join(tmp, `cc-${o.name}`);
    fs.rmSync(root, { recursive: true, force: true });
    fs.mkdirSync(path.join(root, "etc/caddy"), { recursive: true });
    fs.mkdirSync(path.join(root, "run/caddy"), { recursive: true });
    if (o.caddyfile !== undefined) fs.writeFileSync(path.join(root, "etc/caddy/Caddyfile"), o.caddyfile);
    for (const [file, content] of Object.entries(o.globals ?? {})) {
      fs.mkdirSync(path.join(root, "etc/caddy/global.d"), { recursive: true });
      fs.writeFileSync(path.join(root, "etc/caddy/global.d", file), content);
    }
    const server = net.createServer();
    if (o.socket) await new Promise((resolve) => server.listen(path.join(root, "run/caddy/admin.sock"), () => resolve(null)));
    const log = path.join(root, "calls");
    // caddy palsu juga mencatat file apa yang divalidasi, dan apakah drop-in serta Caddyfile lama masih di tempatnya.
    const PATH = fakeBin(`cc-${o.name}`, {
      caddy: `echo "caddy $1" >> "${log}"\ncp "$3" "${root}/validated"\ncat "${root}/etc/caddy/Caddyfile" > "${root}/live-while-validating" 2>/dev/null\n${o.validate ?? ":"}`,
      systemctl: `echo "systemctl $*" >> "${log}"\nif [ "$1" = daemon-reload ]; then test -f "${root}/${DROP_IN}" || echo "drop-in belum ada" >> "${log}"; fi`,
    });
    const r = installFn(o.step ?? "step_caddy_config", { PATH, SP_CADDY_ROOT: root });
    if (o.socket) await new Promise((resolve) => server.close(() => resolve(null)));
    const read = (/** @type {string} */ rel) => fs.readFileSync(path.join(root, rel), "utf8");
    return { ...r, root, read, calls: read("calls").trimEnd().split("\n"), etc: fs.readdirSync(path.join(root, "etc/caddy")).sort() };
  };
  const RESTART = ["systemctl daemon-reload", "caddy validate", "systemctl enable --quiet caddy", "systemctl restart caddy"];

  it("Caddy yang jalan belum punya socket admin: drop-in, daemon-reload, validasi, lalu tepat satu restart (bukan reload)", async () => {
    const r = await run({ name: "lama", caddyfile: "# config lama\n" });
    assert.equal(r.code, 0, r.err + r.out);
    assert.deepEqual(r.calls, RESTART);
    assert.match(r.read(DROP_IN), /^\[Service\]\nRuntimeDirectory=caddy$/m);
    // Yang divalidasi config baru, sementara Caddyfile lama masih di tempatnya; sesudahnya diganti dengan cadangan.
    assert.equal(r.read("validated"), fs.readFileSync(BASE, "utf8"));
    assert.equal(r.read("live-while-validating"), "# config lama\n");
    assert.equal(r.read("etc/caddy/Caddyfile"), fs.readFileSync(BASE, "utf8"));
    assert.equal(r.etc.length, 4, r.etc.join(" "));
    assert.match(r.etc[1] ?? "", /^Caddyfile\.bak-\d{14}$/);
    assert.equal(r.read(`etc/caddy/${r.etc[1]}`), "# config lama\n");
    assert.deepEqual([r.etc[0], ...r.etc.slice(2)], ["Caddyfile", "global.d", "sites"]);
    assert.ok(fs.existsSync(path.join(r.root, "srv/apps")));
  });

  it("socket admin belum ada walau Caddyfile sudah baru (install terputus sebelum restart): tetap restart", async () => {
    const r = await run({ name: "terputus", caddyfile: fs.readFileSync(BASE, "utf8") });
    assert.equal(r.code, 0, r.err + r.out);
    assert.deepEqual(r.calls, RESTART);
    assert.deepEqual(r.etc, ["Caddyfile", "global.d", "sites"]);
  });

  it("socket admin sudah ada: reload, tanpa restart", async () => {
    const r = await run({ name: "baru", caddyfile: fs.readFileSync(BASE, "utf8"), socket: true });
    assert.equal(r.code, 0, r.err + r.out);
    assert.deepEqual(r.calls, [...RESTART.slice(0, 3), "systemctl reload-or-restart caddy"]);
  });

  it("config tidak lolos validasi: gagal, Caddy tidak disentuh, Caddyfile lama tetap terpasang", async () => {
    for (const socket of [false, true]) {
      const r = await run({ name: `rusak-${socket}`, caddyfile: "# config lama\n", socket, validate: "echo 'Error: adapting config' >&2; exit 1" });
      assert.notEqual(r.code, 0);
      assert.deepEqual(r.calls, ["systemctl daemon-reload", "caddy validate"]);
      assert.equal(r.read("etc/caddy/Caddyfile"), "# config lama\n");
      assert.deepEqual(r.etc, ["Caddyfile", "global.d", "sites"]);
    }
  });

  it("step_caddy_check: the new Caddyfile is validated with the owner's files, and nothing changes", async () => {
    const good = await run({ name: "check-ok", step: "step_caddy_check", caddyfile: "# config lama\n" });
    assert.equal(good.code, 0, good.err + good.out);
    assert.deepEqual(good.calls, ["caddy validate"]);
    assert.equal(good.read("validated"), fs.readFileSync(BASE, "utf8"));
    assert.equal(good.read("etc/caddy/Caddyfile"), "# config lama\n");
    assert.deepEqual(good.etc, ["Caddyfile"]);
  });

  it("the owner's own default log: the message names their file and says what to do", async () => {
    const globals = { "10-mine.caddy": "log {\n\toutput stderr\n}\n", "20-other.caddy": "log audit {\n\toutput stderr\n}\n", "30-default.caddy": "\tlog default {\n\t}\n", "40-mail.caddy": "email a@example.com\n" };
    const validate = "echo 'Error: duplicate global log option for: default, at /etc/caddy/Caddyfile.new:17' >&2; exit 1";
    for (const step of ["step_caddy_check", "step_caddy_config"]) {
      const r = await run({ name: `log-${step}`, step, caddyfile: "# config lama\n", globals, validate });
      assert.notEqual(r.code, 0);
      const message = r.out.split("\n").find((line) => line.includes("log <nama>")) ?? "";
      assert.match(message, /global\.d\/10-mine\.caddy/);
      assert.match(message, /global\.d\/30-default\.caddy/);
      assert.doesNotMatch(message, /20-other|40-mail/);
      assert.equal(r.read("etc/caddy/Caddyfile"), "# config lama\n");
      assert.ok(!r.etc.includes("Caddyfile.new"));
    }
  });

  it("Caddyfile: admin API hanya lewat socket milik user caddy, di folder yang dibuat drop-in", () => {
    const lines = fs.readFileSync(BASE, "utf8").split("\n");
    assert.deepEqual(lines.filter((l) => /^\s*admin\b/.test(l)), ["\tadmin unix//run/caddy/admin.sock|0600"]);
  });

  it("Caddyfile: blok global diawali import global.d/*.caddy; situs dari sites/*.caddy", () => {
    const text = fs.readFileSync(path.resolve(import.meta.dirname, "../caddy/Caddyfile"), "utf8");
    const lines = text.split("\n").filter((l) => l.trim() !== "" && !l.trimStart().startsWith("#"));
    assert.equal(lines[0], "{");
    assert.equal(lines[1], "\timport global.d/*.caddy");
    assert.equal(lines.at(-1), "import sites/*.caddy");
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
    timeout: 60000,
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
    // lib/ reads ../vendor/ and ../templates/ relative to itself.
    for (const dir of ["bin", "lib", "vendor", "templates", "package.json"]) assert.match(calls, new RegExp(`^cp -R .*/engine/${dir} .*/usr/local/lib/shiplite\\.new/$`, "m"), dir);
  });

  it("the key of the PHP repository is found from where step_cli puts the engine, not only from the repo", async () => {
    const lib = path.join(tmp, "installed", "lib", "shiplite");
    const bin = path.join(tmp, "installed", "bin");
    fs.mkdirSync(path.dirname(lib), { recursive: true });
    fs.mkdirSync(bin);
    const r = installFn(`SL_LIB="${lib}"; SL_BIN="${bin}"; step_cli`, { PATH: fakeBin("step-cli-key", { chown: "exit 0" }) });
    assert.equal(r.code, 0, r.err + r.out);
    const { installPhp } = await import(pathToFileURL(path.join(lib, "lib", "php-packages.js")).href);
    const paths = platformPaths(path.join(tmp, "installed", "root"));
    let key = "";
    const run = (/** @type {string} */ _cmd, /** @type {string[]} */ args) => {
      if (args.includes("update")) key = fs.readFileSync(paths.phpKeyring, "utf8");
      return { status: args.includes("apt-get") ? 100 : 0, stdout: "", stderr: "E: Stop here\n" };
    };
    await assert.rejects(installPhp({ paths, sys: { run, log: () => {}, now: () => new Date(), sleep: async () => {} } }, "8.4"), /E: Stop here$/);
    assert.match(key, /^-----BEGIN PGP PUBLIC KEY BLOCK-----\n/);
  });

  it("a runtime that is missing at the end is not shown as an installation that failed; the exit code stays", () => {
    const bin = path.join(tmp, "ensure-bin");
    fs.mkdirSync(bin, { recursive: true });
    fs.writeFileSync(path.join(bin, "shiplite"), '#!/bin/sh\necho "✗ Runtime ini belum terpasang: PHP 8.4."\nexit 3\n', { mode: 0o755 });
    const r = installFn(`SL_BIN="${bin}"; UI_LOG="${path.join(tmp, "ensure.log")}"; ENSURE_ARGS=(runtime ensure); run_ensure`, {});
    assert.equal(r.code, 3);
    assert.match(r.out, /^ {4}✗ Runtime ini belum terpasang: PHP 8\.4\.\n {2}✗ Runtime aplikasi belum lengkap \(kode 3\)\nLog lengkap: /m);
  });

  it("an update that stopped between the two renames: the old engine is put back before anything else", () => {
    const lib = path.join(tmp, "restore", "shiplite");
    const run = () => installFn(`SL_LIB="${lib}"; restore_engine`, {});
    const files = () => (fs.existsSync(path.dirname(lib)) ? fs.readdirSync(path.dirname(lib)).sort() : []);
    fs.rmSync(path.dirname(lib), { recursive: true, force: true });
    assert.equal(run().code, 0, "new server");
    assert.deepEqual(files(), []);
    fs.mkdirSync(`${lib}.old/bin`, { recursive: true });
    assert.equal(run().code, 0);
    assert.deepEqual(files(), ["shiplite"]);
    assert.ok(fs.existsSync(`${lib}/bin`));
    // Both exist: the update stopped later, and the engine in place is the new one.
    fs.mkdirSync(`${lib}.old/old`, { recursive: true });
    assert.equal(run().code, 0);
    assert.deepEqual(fs.readdirSync(lib), ["bin"]);
    const main = fs.readFileSync(path.join(SETUP, "install.sh"), "utf8");
    assert.ok(main.lastIndexOf("restore_engine\n") < main.indexOf('for i in "${!STEP_FUNCS[@]}"'), "called before the first step");
  });

  it("step_cli replaces the running engine by renaming, so it is missing only for an instant", () => {
    const log = path.join(tmp, "step-cli-order.log");
    fs.rmSync(log, { force: true });
    const noop = "exit 0";
    const lib = "/usr/local/lib/shiplite";
    const seen = (/** @type {string} */ name) => `echo "${name} $*" >> "${log}"`;
    // Every path "exists", as on a server that is being updated.
    const PATH = fakeBin("step-cli-order", { rm: seen("rm"), mv: seen("mv"), mkdir: noop, cp: noop, chown: noop, chmod: noop, ln: noop });
    const r = installFn("[() { return 0; }; step_cli", { PATH });
    assert.equal(r.code, 0, r.err + r.out);
    assert.deepEqual(fs.readFileSync(log, "utf8").trim().split("\n"), [
      `rm -rf ${lib}.new ${lib}.old`,
      `mv -T ${lib} ${lib}.old`,
      `mv -T ${lib}.new ${lib}`,
      `rm -rf ${lib}.old`,
    ]);
  });
});
