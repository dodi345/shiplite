// @ts-check
// Workflow GitHub: langkah "Baca deploy.json" dijalankan sungguhan terhadap template contoh,
// dan action pihak ketiga harus dikunci ke commit.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import { callerWorkflow } from "../lib/app-admin.js";
import { parseManifest } from "../lib/manifest.js";

const root = path.resolve(import.meta.dirname, "..");
const workflow = fs.readFileSync(path.join(root, "..", ".github/workflows/deploy.yml"), "utf8");

/** Skrip node inline langkah "Baca deploy.json": teks di antara `-e '` dan `'` penutup. */
function manifestScript() {
  const step = workflow.slice(workflow.indexOf("- name: Baca deploy.json"));
  const start = step.indexOf("node --input-type=module -e '") + "node --input-type=module -e '".length;
  const end = step.indexOf("\n          '", start);
  assert.ok(start > 0 && end > start, "skrip inline tidak ditemukan");
  return step.slice(start, end);
}

/**
 * @param {unknown} manifest isi deploy.json
 * @param {Record<string, string>} [files] berkas lain di repo
 * @returns {{ status: number | null, output: string, stderr: string }}
 */
function runStep(manifest, files = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "shiplite-wf-"));
  try {
    fs.writeFileSync(path.join(dir, "deploy.json"), JSON.stringify(manifest));
    for (const [file, text] of Object.entries(files)) fs.writeFileSync(path.join(dir, file), text);
    const out = path.join(dir, "github-output");
    fs.writeFileSync(out, "");
    const r = spawnSync(process.execPath, ["--input-type=module", "-e", manifestScript()], {
      cwd: dir,
      env: { ...process.env, GITHUB_OUTPUT: out },
      encoding: "utf8",
    });
    return { status: r.status, output: fs.readFileSync(out, "utf8"), stderr: r.stderr };
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

/** @param {string} name */
function template(name) {
  return JSON.parse(fs.readFileSync(path.join(root, "templates", name), "utf8"));
}

/**
 * @param {Partial<Record<"node"|"python"|"php"|"go"|"rust"|"bun"|"bun_required"|"pnpm", string>>} values
 */
const outputs = (values) =>
  ["node", "python", "php", "go", "rust", "bun", "bun_required", "pnpm"]
    .map((key) => `${key}=${values[/** @type {"node"} */ (key)] ?? ""}\n`)
    .join("");

/** Whether the engine accepts this deployment file. @param {unknown} manifest */
function accepted(manifest) {
  try {
    parseManifest(manifest);
    return true;
  } catch {
    return false;
  }
}

describe("workflow deploy.yml: langkah Baca deploy.json", () => {
  it("app node lama: output persis node=24, sisanya kosong", () => {
    const r = runStep(template("deploy.node.json"));
    assert.equal(r.status, 0);
    assert.equal(r.output, outputs({ node: "24" }));
  });

  it("app python: python=3.12", () => {
    const r = runStep(template("deploy.python.json"));
    assert.equal(r.status, 0);
    assert.equal(r.output, outputs({ python: "3.12" }));
  });

  it("app php: php=8.6", () => {
    const r = runStep(template("deploy.php.json"));
    assert.equal(r.status, 0);
    assert.equal(r.output, outputs({ php: "8.6" }));
  });

  it("app binary: go=1.27", () => {
    const r = runStep(template("deploy.binary.json"));
    assert.equal(r.status, 0);
    assert.equal(r.output, outputs({ go: "1.27" }));
  });

  it("app rust dan bun: versi dari templat", () => {
    assert.equal(runStep(template("deploy.rust.json")).output, outputs({ rust: template("deploy.rust.json").rust }));
    assert.equal(runStep(template("deploy.bun.json")).output, outputs({ bun: template("deploy.bun.json").bun, bun_required: "1" }));
  });

  it("bun.lock tanpa field bun: Bun 1; field bun menang atas itu", () => {
    const node = template("deploy.node.json");
    assert.equal(runStep(node, { "bun.lock": "{}" }).output, outputs({ node: "24", bun: "1" }));
    assert.equal(runStep(template("deploy.bun.json"), { "bun.lock": "{}" }).output, outputs({ bun: "1.5", bun_required: "1" }));
  });

  it("pnpm-lock.yaml: pnpm dari packageManager, selain itu 10", () => {
    const node = template("deploy.node.json");
    /** @param {string} [packageJson] */
    const pnpm = (packageJson) =>
      runStep(node, { "pnpm-lock.yaml": "", ...(packageJson === undefined ? {} : { "package.json": packageJson }) });
    for (const [packageJson, version] of /** @type {[string | undefined, string][]} */ ([
      [undefined, "10"],
      ["{}", "10"],
      ["rusak", "10"],
      ['{"packageManager":"pnpm@9.15.9"}', "9.15.9"],
      ['{"packageManager":"pnpm@9"}', "9"],
      ['{"packageManager":"pnpm@9.1"}', "9.1"],
      ['{"packageManager":"pnpm@11.0.0-rc.1+sha512.abcdef"}', "11.0.0-rc.1"],
      ['{"packageManager":"yarn@4.0.0"}', "10"],
      ['{"packageManager":"pnpm@9.0.0\\nnode=1"}', "10"],
      ['{"packageManager":"pnpm@latest; id"}', "10"],
    ])) {
      const r = pnpm(packageJson);
      assert.equal(r.status, 0, packageJson);
      assert.equal(r.output, outputs({ node: "24", pnpm: version }), packageJson);
    }
    assert.equal(runStep(node, { "package.json": '{"packageManager":"pnpm@9.15.9"}' }).output, outputs({ node: "24" }));
  });

  it("versi rust atau bun tidak valid → gagal tanpa menulis output", () => {
    for (const field of ["rust", "bun"]) {
      for (const bad of ["latest", "1.90\nnode=1", "$(id)", "2.0"]) {
        const r = runStep({ ...template(`deploy.${field}.json`), [field]: bad });
        assert.notEqual(r.status, 0, `${field}=${JSON.stringify(bad)}`);
        assert.equal(r.output, "");
      }
    }
  });

  it("pesan versi tidak valid memakai contoh alatnya", () => {
    for (const [field, example] of [["rust", "1.90"], ["bun", "1.5"]]) {
      const r = runStep({ ...template(`deploy.${field}.json`), [/** @type {string} */ (field)]: "latest" });
      assert.ok(r.stderr.includes(`deploy.json ${field}: misalnya "${example}"`), r.stderr);
    }
  });

  it("versi php tidak valid → gagal", () => {
    const r = runStep({ ...template("deploy.php.json"), php: "7" });
    assert.notEqual(r.status, 0);
  });

  it("versi go tidak valid → gagal", () => {
    const r = runStep({ ...template("deploy.binary.json"), go: "latest" });
    assert.notEqual(r.status, 0);
  });
});

/**
 * Isi blok `run: |` sebuah langkah, tanpa indentasi.
 * @param {string} name awalan nama langkah
 */
function runScript(name) {
  const step = workflow.slice(workflow.indexOf(`- name: ${name}`));
  const lines = step.slice(step.indexOf("run: |\n") + "run: |\n".length).split("\n");
  const end = lines.findIndex((l) => l !== "" && !l.startsWith(" ".repeat(10)));
  return lines.slice(0, end === -1 ? lines.length : end).map((l) => l.slice(10)).join("\n");
}

describe("workflow deploy.yml: judul commit di paket", () => {
  /**
   * Jalankan langkah "Bungkus paket" sungguhan, lalu baca .shiplite-commit dari paketnya.
   * @param {string | null} message pesan commit; null = bukan repo git
   * @param {Record<string, unknown>} [manifest] isi deploy.json selain package
   */
  function pack(message, manifest = { type: "node" }) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "shiplite-wf-"));
    try {
      const repo = path.join(dir, "repo");
      const temp = path.join(dir, "temp");
      fs.mkdirSync(repo);
      fs.mkdirSync(temp);
      fs.writeFileSync(path.join(repo, "deploy.json"), JSON.stringify({ ...manifest, package: ["app.txt"] }));
      fs.writeFileSync(path.join(repo, "app.txt"), "x");
      const env = {
        ...process.env,
        RUNNER_TEMP: temp,
        GIT_CEILING_DIRECTORIES: dir,
        GIT_CONFIG_GLOBAL: "/dev/null",
        GIT_AUTHOR_NAME: "t",
        GIT_AUTHOR_EMAIL: "t@example.com",
        GIT_COMMITTER_NAME: "t",
        GIT_COMMITTER_EMAIL: "t@example.com",
      };
      if (message !== null) {
        for (const args of [["init", "-q"], ["add", "."], ["commit", "-q", "-m", message]]) {
          assert.equal(spawnSync("git", args, { cwd: repo, env }).status, 0, args.join(" "));
        }
      }
      // Sama dengan shell bawaan GitHub untuk `run:` tanpa `shell:`.
      const r = spawnSync("bash", ["-e", "-c", runScript("Bungkus paket")], { cwd: repo, env, encoding: "utf8" });
      assert.equal(r.status, 0, r.stderr);
      assert.equal(r.stderr, "");
      const tgz = path.join(temp, "release.tgz");
      const list = spawnSync("tar", ["-tzf", tgz], { encoding: "utf8" }).stdout.trim().split("\n");
      assert.deepEqual(list, ["deploy.json", "app.txt", ".shiplite-commit"]);
      return { title: spawnSync("tar", ["-xzOf", tgz, ".shiplite-commit"], { encoding: "utf8" }).stdout, dir };
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }

  it("baris pertama pesan commit apa adanya, tidak dijalankan shell", () => {
    const title = `Perbaiki "login" $(touch bocor) \`id\` \${{ github.token }}`;
    assert.equal(pack(`${title}\n\nisi pesan`).title, `${title}\n`);
  });

  it("dipotong di 480 byte, jadi judul non-ASCII 120 karakter tetap utuh", () => {
    assert.equal(pack("x".repeat(600)).title, `${"x".repeat(480)}\n`);
    assert.equal(pack("é".repeat(120)).title, `${"é".repeat(120)}\n`);
  });

  it("situs statis yang menyajikan akar paket → berkas kosong (server 0.3 akan menyajikannya publik)", () => {
    for (const root of [undefined, null, ".", "./", "./.", ".//"]) {
      assert.equal(pack("rahasia", { type: "static", root }).title, "", JSON.stringify(root));
    }
  });

  it("app php yang melayani akar paket → berkas kosong (php_server juga menyajikan file statis)", () => {
    for (const root of [".", "./", "./.", ".//"]) {
      assert.equal(pack("rahasia", { type: "php", root }).title, "", root);
    }
  });

  it("root lain, php mode start, dan app service → judul ikut", () => {
    for (const manifest of [{ type: "static", root: "dist" }, { type: "static", root: ".well" }, { type: "php", root: "public" }, { type: "php", start: ["php", "bot.php"] }, { type: "php", root: null, start: ["php", "bot.php"] }, { type: "python" }]) {
      assert.equal(pack("judul", manifest).title, "judul\n", JSON.stringify(manifest));
    }
  });

  it("tanpa commit yang bisa dibaca: berkas kosong, tanpa gagal atau peringatan", () => {
    assert.equal(pack(null).title, "");
  });

  it("judul tidak pernah lewat interpolasi ${{ }} di skrip atau argumen SSH", () => {
    for (const name of ["Bungkus paket", "Kirim ke server"]) assert.doesNotMatch(runScript(name), /\$\{\{|head_commit/);
    assert.doesNotMatch(runScript("Kirim ke server"), /shiplite-commit|git log|meta/);
    assert.match(runScript("Kirim ke server"), /"deploy \$GITHUB_SHA \$GITHUB_REPOSITORY" < "\$RUNNER_TEMP\/release\.tgz"/);
  });

  it("batas waktu 30 menit: server boleh menunggu kunci app sampai 10 menit", () => {
    assert.match(workflow, /^ {4}timeout-minutes: 30$/m);
  });
});

/**
 * Blok satu langkah, sampai langkah berikutnya.
 * @param {string} name
 */
function stepBlock(name) {
  const start = workflow.indexOf(`- name: ${name}\n`);
  assert.ok(start > 0, `langkah "${name}" tidak ada`);
  const end = workflow.indexOf("\n      - ", start + 1);
  return workflow.slice(start, end);
}

/**
 * Jalankan langkah penyiapan dengan npm dan rustup tiruan yang mencatat argumennya.
 * @param {string} name
 * @param {Record<string, string>} env
 * @param {{ fail?: boolean }} [opts] fail: perintah tiruan keluar dengan galat
 */
function setup(name, env, opts = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "shiplite-wf-"));
  try {
    for (const tool of ["npm", "rustup"]) {
      const script = `#!/bin/sh\necho "${tool} $*" >> "${dir}/calls"\nexit ${opts.fail ? 1 : 0}\n`;
      fs.writeFileSync(path.join(dir, tool), script, { mode: 0o755 });
    }
    const r = spawnSync("bash", ["-e", "-c", runScript(name)], {
      cwd: dir,
      env: { ...process.env, PATH: `${dir}:${process.env.PATH}`, RUNNER_TEMP: "/runner/temp", ...env },
      encoding: "utf8",
    });
    return { status: r.status, stdout: r.stdout, calls: fs.readFileSync(path.join(dir, "calls"), "utf8").trim().split("\n") };
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

describe("workflow deploy.yml: alat build", () => {
  it("deploy.yml menyiapkan Rust, Bun, atau pnpm hanya jika diperlukan; action pihak ketiga dikunci ke sha", () => {
    for (const [name, output, variable] of [["Siapkan Rust", "rust", "RUST_VERSION"], ["Siapkan Bun", "bun", "BUN_VERSION"], ["Siapkan pnpm", "pnpm", "PNPM_VERSION"]]) {
      const block = stepBlock(name);
      assert.ok(block.includes(`if: steps.manifest.outputs.${output} != ''`), name);
      assert.ok(block.includes(`${variable}: \${{ steps.manifest.outputs.${output} }}`), name);
      // Versi hanya lewat env, tidak pernah disisipkan ke skrip.
      assert.doesNotMatch(runScript(name), /\$\{\{/);
      // Sesudah setup-node: pnpm dan bun masuk ke Node yang dipakai build.
      const at = workflow.indexOf(`- name: ${name}`);
      assert.ok(at > workflow.indexOf("uses: actions/setup-node@") && at < workflow.indexOf("- name: Build\n"), name);
    }
    const uses = [...workflow.matchAll(/uses: (\S+)@(.*)$/gm)];
    assert.ok(uses.length >= 5);
    for (const [, action, ref] of uses) {
      if (["actions/checkout", "actions/setup-node", "actions/setup-python"].includes(action ?? "")) continue;
      assert.match(ref ?? "", /^[0-9a-f]{40} # v?\d/, action);
    }
  });

  it("perintah penyiapan memakai versi dari env; pnpm dan bun ke folder sendiri", () => {
    assert.deepEqual(setup("Siapkan Rust", { RUST_VERSION: "1.90" }).calls, ["rustup toolchain install 1.90 --profile minimal", "rustup default 1.90"]);
    const prefix = "npm install -g --prefix /runner/temp/shiplite-tools";
    assert.deepEqual(setup("Siapkan Bun", { BUN_VERSION: "1.5", BUN_REQUIRED: "1" }).calls, [`${prefix} --allow-scripts=bun bun@1.5`]);
    assert.deepEqual(setup("Siapkan pnpm", { PNPM_VERSION: "10" }).calls, [`${prefix} --allow-scripts=pnpm pnpm@10`]);
  });

  it("gagal memasang alat: peringatan jika hanya ditebak dari lockfile, galat jika deploy.json memintanya", () => {
    for (const [name, env] of /** @type {[string, Record<string, string>][]} */ ([
      ["Siapkan pnpm", { PNPM_VERSION: "10" }],
      ["Siapkan Bun", { BUN_VERSION: "1", BUN_REQUIRED: "" }],
    ])) {
      const r = setup(name, env, { fail: true });
      assert.equal(r.status, 0, name);
      assert.match(r.stdout, /^::warning::/m, name);
    }
    const r = setup("Siapkan Bun", { BUN_VERSION: "1.5", BUN_REQUIRED: "1" }, { fail: true });
    assert.notEqual(r.status, 0);
    assert.match(r.stdout, /^::error::/m);
    assert.ok(stepBlock("Siapkan Bun").includes("BUN_REQUIRED: ${{ steps.manifest.outputs.bun_required }}"));
  });

  it("build lama yang memasang corepack sendiri tidak bentrok dengan pnpm yang disiapkan", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "shiplite-wf-"));
    try {
      /** @param {string} name @param {string[]} bins paket tiruan dengan nama bin yang sama dengan aslinya */
      const fakePackage = (name, bins) => {
        const folder = path.join(dir, name);
        fs.mkdirSync(folder);
        const bin = Object.fromEntries(bins.map((b) => [b, "cli.js"]));
        fs.writeFileSync(path.join(folder, "package.json"), JSON.stringify({ name, version: "1.0.0", bin }));
        fs.writeFileSync(path.join(folder, "cli.js"), "#!/usr/bin/env node\n", { mode: 0o755 });
        return folder;
      };
      const pnpm = fakePackage("pnpm", ["pnpm"]);
      const corepack = fakePackage("corepack", ["corepack", "pnpm"]);
      const global = path.join(dir, "global");
      const temp = path.join(dir, "temp");
      // npm sungguhan, tanpa jaringan, dengan prefix global milik tes.
      const env = {
        ...process.env,
        PATH: `${path.join(global, "bin")}:${process.env.PATH}`,
        RUNNER_TEMP: temp,
        PNPM_VERSION: `file:${pnpm}`,
        npm_config_prefix: global,
        npm_config_cache: path.join(dir, "cache"),
        npm_config_offline: "true",
        npm_config_update_notifier: "false",
      };
      /** @param {string} script */
      const run = (script) => spawnSync("bash", ["-e", "-c", script], { cwd: dir, env, encoding: "utf8" });
      const prepared = run(runScript("Siapkan pnpm"));
      assert.equal(prepared.status, 0, prepared.stderr);
      assert.doesNotMatch(prepared.stdout, /::warning::/);
      /** @param {string} build */
      const buildStep = (build) => {
        fs.writeFileSync(path.join(dir, "deploy.json"), JSON.stringify({ build }));
        const r = run(runScript("Build"));
        assert.equal(r.status, 0, r.stderr);
      };
      // Tanpa pemasangan sendiri, build menemukan pnpm yang disiapkan.
      buildStep("command -v pnpm > which");
      assert.equal(fs.readFileSync(path.join(dir, "which"), "utf8"), `${temp}/shiplite-tools/bin/pnpm\n`);
      // Yang dipasang build sendiri berhasil dan menang.
      buildStep(`npm install -g "${corepack}" && command -v pnpm > which`);
      assert.equal(fs.readFileSync(path.join(dir, "which"), "utf8"), `${global}/bin/pnpm\n`);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("templat bun membangun untuk prosesor tanpa AVX2", () => {
    assert.match(template("deploy.bun.json").build, / --target=bun-linux-x64-baseline /);
  });

  it("templat rust membangun sesuai Cargo.lock", () => {
    assert.match(template("deploy.rust.json").build, /^cargo build --release --locked /);
  });
});

/**
 * Variables of a step as GitHub fills them in from the expressions in its `env:`.
 * @param {string} name
 * @param {{ app: string, outputs: Record<string, string> }} context
 */
function stepEnv(name, { app, outputs }) {
  const block = stepBlock(name);
  /** @type {Record<string, string>} */
  const env = {};
  for (const [, key = "", expression = ""] of block.slice(0, block.indexOf("run: |")).matchAll(/^ {10}(\w+): \$\{\{ (.+) \}\}$/gm)) {
    const output = /^steps\.manifest\.outputs\.(\w+)$/.exec(expression)?.[1];
    assert.ok(output !== undefined || expression === "inputs.app", expression);
    env[key] = output === undefined ? app : (outputs[output] ?? "");
  }
  return env;
}

/**
 * The steps that read the deployment file, build and pack, as GitHub runs them one after the other.
 * @param {Record<string, unknown>} files text, or an object that is written as JSON
 * @param {{ app?: string, links?: Record<string, string>, only?: "manifest" }} [options] links: symlinks and their targets
 */
function runWorkflow(files, { app = "", links = {}, only } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "shiplite-wf-"));
  try {
    const repo = path.join(dir, "repo");
    const temp = path.join(dir, "temp");
    for (const folder of [repo, temp, path.join(dir, "outside")]) fs.mkdirSync(folder);
    for (const [file, content] of Object.entries(files)) {
      fs.mkdirSync(path.dirname(path.join(repo, file)), { recursive: true });
      fs.writeFileSync(path.join(repo, file), typeof content === "string" ? content : JSON.stringify(content));
    }
    for (const [link, target] of Object.entries(links)) fs.symlinkSync(target, path.join(repo, link));
    const output = path.join(dir, "output");
    const githubEnv = path.join(dir, "env");
    for (const file of [output, githubEnv]) fs.writeFileSync(file, "");
    const fixed = { ...process.env, RUNNER_TEMP: temp, GITHUB_OUTPUT: output, GITHUB_ENV: githubEnv, GITHUB_SHA: "abc", GIT_CEILING_DIRECTORIES: dir };
    /** @type {Record<string, string>} */
    const outputs = {};
    let log = "";
    for (const step of only === "manifest" ? ["Baca deploy.json"] : ["Baca deploy.json", "Build", "Bungkus paket"]) {
      const env = { ...fixed, ...stepEnv(step, { app, outputs }) };
      const r = spawnSync("bash", ["-e", "-c", runScript(step)], { cwd: repo, env, encoding: "utf8" });
      log += r.stdout + r.stderr;
      if (r.status !== 0) return { ok: false, failed: step, log, outputs, list: [], text: () => "" };
      if (step === "Baca deploy.json") {
        for (const line of fs.readFileSync(output, "utf8").trimEnd().split("\n")) outputs[line.slice(0, line.indexOf("="))] = line.slice(line.indexOf("=") + 1);
      }
    }
    assert.equal(fs.readFileSync(githubEnv, "utf8"), "");
    if (only === "manifest") return { ok: true, failed: null, log, outputs, list: [], text: () => "" };
    for (const [file, content] of Object.entries(files)) {
      if (typeof content !== "string") assert.equal(fs.readFileSync(path.join(repo, file), "utf8"), JSON.stringify(content), `${file} in the checkout was changed`);
    }
    const unpacked = path.join(dir, "unpacked");
    fs.mkdirSync(unpacked);
    const tgz = path.join(temp, "release.tgz");
    const list = spawnSync("tar", ["-tzf", tgz], { encoding: "utf8" }).stdout.trim().split("\n");
    assert.equal(spawnSync("tar", ["-xzf", tgz, "-C", unpacked]).status, 0);
    /** @type {Record<string, string>} */
    const texts = {};
    for (const entry of fs.readdirSync(unpacked, { recursive: true, withFileTypes: true })) {
      if (!entry.isFile()) continue;
      const file = path.join(entry.parentPath, entry.name);
      texts[path.relative(unpacked, file)] = fs.readFileSync(file, "utf8");
    }
    return { ok: true, failed: null, log, outputs, list, text: (/** @type {string} */ file) => texts[file] ?? "" };
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

describe("workflow deploy.yml: one of several apps", () => {
  const web = { name: "toko-web", type: "node", node: "24", package: ["out.txt"] };

  it("app reads .shiplite/<app>.json, and the package holds it as deploy.json", () => {
    const other = { name: "toko-api", type: "php", php: "8.6", package: ["none"] };
    const r = runWorkflow({ "deploy.json": other, ".shiplite/toko-web.json": { ...web, build: "echo web > out.txt" } }, { app: "toko-web" });
    assert.ok(r.ok, r.log);
    assert.equal(r.outputs.node, "24");
    assert.equal(r.outputs.php, "");
    assert.deepEqual(r.list, ["deploy.json", "out.txt", ".shiplite-commit"]);
    // Without the fields of the build it is the file itself, byte for byte.
    assert.equal(r.text("deploy.json"), JSON.stringify({ ...web, build: "echo web > out.txt" }));
  });

  it("refuses a name that is no app name, before it reads a file", () => {
    for (const app of ["../x", "x/../../y", "Toko", "a", "toko web", "$(id)", "x\nnode=1"]) {
      const r = runWorkflow({ "deploy.json": web, "x.json": web }, { app, only: "manifest" });
      assert.ok(!r.ok, JSON.stringify(app));
      assert.match(r.log, /Error: aplikasi di workflow: huruf kecil/, JSON.stringify(app));
    }
  });

  it("refuses the file of another app and says when there is none, in words that the panel explains", () => {
    const other = runWorkflow({ ".shiplite/toko-web.json": { ...web, name: "toko-api" } }, { app: "toko-web", only: "manifest" });
    assert.match(other.log, /^Error: deploy\.json name: "toko-api", padahal workflow ini untuk aplikasi "toko-web" \(berkas \.shiplite\/toko-web\.json\)$/m);
    const none = runWorkflow({ "deploy.json": web }, { app: "toko-web", only: "manifest" });
    assert.match(none.log, /^Error: deploy\.json tidak ditemukan \(berkas \.shiplite\/toko-web\.json\)$/m);
    // failure-rules.js recognizes a file that is no JSON by this text, which GitHub prints at most 60 lines above the error.
    const script = runScript("Baca deploy.json").split("\n");
    const at = script.findIndex((line) => line.includes('JSON.parse(fs.readFileSync("deploy.json"'));
    assert.ok(at !== -1 && script.length - at < 45, `${script.length - at} lines`);
  });

  it("every app has its own queue", () => {
    assert.match(workflow, /^ {6}group: shiplite-deploy-\$\{\{ github\.repository \}\}-\$\{\{ inputs\.app \}\}$/m);
    assert.match(workflow, /^ {4}inputs:\n {6}app:\n {8}description: .*\n {8}type: string\n {8}required: false\n {8}default: ""$/m);
  });

  it("inputs and values of the deployment file never become part of a script", () => {
    for (const name of ["Baca deploy.json", "Build", "Bungkus paket"]) assert.doesNotMatch(runScript(name), /\$\{\{/);
    assert.doesNotMatch(workflow, /GITHUB_ENV/);
  });
});

describe("workflow deploy.yml: directory", () => {
  const web = { name: "toko-web", type: "node", node: "24", directory: "apps/web", package: ["out.txt"] };

  it("build, lock files and package come from that folder", () => {
    const files = {
      "deploy.json": { ...web, build: "pwd > out.txt" },
      "bun.lock": "",
      "out.txt": "root",
      "apps/web/pnpm-lock.yaml": "",
      "apps/web/package.json": '{"packageManager":"pnpm@9.15.9"}',
    };
    const r = runWorkflow(files);
    assert.ok(r.ok, r.log);
    assert.equal(r.outputs.pnpm, "9.15.9");
    assert.match(r.text("out.txt"), /\/repo\/apps\/web\n$/);
    assert.deepEqual(r.list, ["deploy.json", "out.txt", ".shiplite-commit"]);
    // Also with a slash at the end, and for an app beside others.
    const { "deploy.json": manifest, ...rest } = files;
    const second = runWorkflow({ ...rest, ".shiplite/toko-web.json": { ...manifest, directory: "apps/web/" } }, { app: "toko-web" });
    assert.match(second.text("out.txt"), /\/repo\/apps\/web\n$/, second.log);
  });

  it("in a workspace the lock file is in the root; one of the folder itself comes first", () => {
    const tools = (/** @type {Record<string, unknown>} */ files) => {
      const { outputs: found } = runWorkflow({ "deploy.json": web, "apps/web/package.json": '{"packageManager":"pnpm@8.1.0"}', "package.json": '{"packageManager":"pnpm@9.15.9"}', ...files }, { only: "manifest" });
      return [found.pnpm, found.bun];
    };
    assert.deepEqual(tools({ "pnpm-lock.yaml": "" }), ["9.15.9", ""]);
    assert.deepEqual(tools({ "pnpm-lock.yaml": "", "apps/web/pnpm-lock.yaml": "" }), ["8.1.0", ""]);
    assert.deepEqual(tools({ "bun.lock": "" }), ["", "1"]);
    assert.deepEqual(tools({}), ["", ""]);
  });

  it("the cache of npm follows the lock file of that folder", () => {
    const step = workflow.slice(workflow.indexOf("- uses: actions/setup-node@"), workflow.indexOf("- uses: actions/setup-python@"));
    assert.ok(step.includes("cache: ${{ hashFiles(format('{0}package-lock.json', steps.manifest.outputs.folder)) != '' && 'npm' || '' }}\n"));
    assert.ok(step.includes("cache-dependency-path: ${{ steps.manifest.outputs.folder }}package-lock.json\n"));
    assert.equal(runWorkflow({ "deploy.json": web, "apps/web/x": "" }, { only: "manifest" }).outputs.folder, "apps/web/");
    assert.equal(runWorkflow({ "deploy.json": { ...web, directory: null } }, { only: "manifest" }).outputs.folder, undefined);
  });

  it("accepts and refuses the same folders as the engine", () => {
    for (const directory of ["apps/web", "apps/web/", "a.b/@c/d+e", "/x", "../x", "a/../b", "a b", "", ".", "./", "-x", "a//b", "a\nnode=1", "x".repeat(201), 1, ["web"], null]) {
      const manifest = { ...web, directory };
      const valid = accepted({ ...template("deploy.node.json"), directory });
      const real = typeof directory === "string" && valid ? { [`${directory.replace(/\/$/, "")}/x`]: "" } : {};
      const r = runWorkflow({ "deploy.json": manifest, ...real }, { only: "manifest" });
      assert.equal(r.ok, valid, JSON.stringify(directory));
      if (!valid) assert.match(r.log, /^Error: deploy\.json directory: /m, JSON.stringify(directory));
    }
  });

  it("refuses a folder that is missing, is a file, or leads out of the repository; a link inside it is fine", () => {
    const manifest = { "deploy.json": { ...web, directory: "web", build: "echo x > out.txt" } };
    for (const [files, links] of /** @type {[Record<string, string>, Record<string, string>][]} */ ([
      [{}, {}],
      [{ web: "a file" }, {}],
      [{}, { web: "../outside" }],
      [{}, { web: "/" }],
      [{}, { web: "." }],
    ])) {
      const r = runWorkflow({ ...manifest, ...files }, { links, only: "manifest" });
      assert.match(r.log, /^Error: deploy\.json directory: folder "web" tidak ada di repositori/m, JSON.stringify([files, links]));
    }
    const inside = runWorkflow({ ...manifest, "apps/web/x": "" }, { links: { web: "apps/web" } });
    assert.ok(inside.ok, inside.log);
    assert.equal(inside.text("out.txt"), "x\n");
  });
});

describe("workflow deploy.yml: build_env and the deploy.json of the package", () => {
  const web = { name: "toko-web", type: "node", node: "24", package: ["out.txt"] };

  it("values reach the build as they are, and nothing else", () => {
    const value = `a "b" 'c' $(touch leaked) \`id\` $HOME \\n = é`;
    const build = 'printf "%s|%s|%s|%s" "$NEXT_PUBLIC_A" "$EMPTY" "$BUILD" "$UID_LABEL" > out.txt; env > env.txt; ls >> env.txt';
    const r = runWorkflow({ "deploy.json": { ...web, package: ["out.txt", "env.txt"], build, build_env: { NEXT_PUBLIC_A: value, EMPTY: "", BUILD: "x", UID_LABEL: "y" } } });
    assert.ok(r.ok, r.log);
    assert.equal(r.text("out.txt"), `${value}||x|y`);
    assert.doesNotMatch(r.text("env.txt"), /^leaked$|^SHIPLITE_/m);
    assert.match(r.text("env.txt"), /^GITHUB_SHA=abc$/m);
  });

  it("a build that fails still stops the deployment", () => {
    assert.equal(runWorkflow({ "deploy.json": { ...web, build: "false; true", build_env: { A: "x" } } }).failed, "Build");
  });

  it("accepts and refuses the same names and values as the engine", () => {
    const names = ["NEXT_PUBLIC_A", "_a1", "1A", "A-B", "", "A B", "A\nB", "x".repeat(101), "API_SECRET", "next_private_x", "DB_PASSWORD", "VITE_TOKEN", "API_KEY", "APP_KEY", "DATABASE_URL", "DB_PASS", "SMTP_PASSWD", "AWS_ACCESS_KEY_ID", "GOOGLE_CREDENTIALS", "VITE_MAPS_KEY", "NEXT_PUBLIC_X_KEY", "COMPASS_URL"];
    const runner = ["PATH", "Path", "HOME", "SHELL", "SHELLOPTS", "BASHOPTS", "BASH_ENV", "BASH_FUNC_x", "ENV", "IFS", "CDPATH", "NODE_OPTIONS", "LD_PRELOAD", "GITHUB_ENV", "RUNNER_TEMP", "ACTIONS_X", "SHIPLITE_FOLDER", "PATHS", "NODE_ENV"];
    const values = [1, null, true, "", "a\nb", "a\rb", "a\u0000", "a\u0085", "x".repeat(1000), "x".repeat(1001)];
    const many = (/** @type {number} */ count) => Object.fromEntries(Array.from({ length: count }, (_, i) => [`A${i}`, "x"]));
    for (const buildEnv of [...[...names, ...runner].map((name) => ({ [name]: "x" })), ...values.map((value) => ({ A: value })), many(50), many(51), ["A"], "A=x", null, {}]) {
      const valid = accepted({ ...template("deploy.node.json"), build_env: buildEnv });
      const r = runWorkflow({ "deploy.json": { ...web, build_env: buildEnv } }, { only: "manifest" });
      const what = JSON.stringify(buildEnv).slice(0, 80);
      assert.equal(r.ok, valid, what);
      if (!valid) assert.match(r.log, /^Error: deploy\.json build_env/m, what);
    }
  });

  it("a name cannot write a line of its own to the log, where GitHub reads commands", () => {
    const r = runWorkflow({ "deploy.json": { ...web, build_env: { "A\n::add-path::/x": "x" } } }, { only: "manifest" });
    assert.ok(!r.ok);
    assert.doesNotMatch(r.log, /^::/m);
  });

  it("the package has no field that a server before 0.9 refuses", () => {
    const manifest = { ...web, build: "echo x > out.txt", memory: "300M" };
    for (const extra of [{ build_env: { A: "x" } }, { directory: "apps/web" }, { directory: null, build_env: null }, { directory: "apps/web", build_env: {} }]) {
      const r = runWorkflow({ "deploy.json": { ...extra, ...manifest }, "apps/web/x": "" });
      assert.ok(r.ok, r.log);
      assert.deepEqual(JSON.parse(r.text("deploy.json")), manifest, JSON.stringify(extra));
      assert.deepEqual(r.list, ["deploy.json", "out.txt", ".shiplite-commit"]);
    }
  });

  it("nor when package takes the whole folder, with a deploy.json of its own", () => {
    for (const all of [".", "./", "./.", "deploy.json", "./deploy.json"]) {
      const whole = { ...web, package: [all] };
      const own = runWorkflow({ "deploy.json": { ...whole, build_env: { A: "x" } } });
      assert.deepEqual(JSON.parse(own.text("deploy.json")), whole, all);
      const beside = runWorkflow({ "deploy.json": { name: "toko-api" }, ".shiplite/toko-web.json": whole }, { app: "toko-web" });
      assert.deepEqual(JSON.parse(beside.text("deploy.json")), whole, all);
    }
  });

  it("a repository with one app: the package is the same as before", () => {
    const text = '{\n\t"name": "toko-web", "type": "node",\n "package": ["."], "build": "echo x > out.txt" }\n\n';
    const r = runWorkflow({ "deploy.json": text });
    assert.ok(r.ok, r.log);
    assert.equal(r.text("deploy.json"), text);
    assert.deepEqual(r.list.filter((entry) => entry !== "./"), ["deploy.json", ...r.list.filter((entry) => /^\.\/./.test(entry)), ".shiplite-commit"]);
    assert.deepEqual(Object.keys(r.outputs), ["node", "python", "php", "go", "rust", "bun", "bun_required", "pnpm"]);
  });
});

describe("templat pemanggil", () => {
  const source = fs.readFileSync(path.join(root, "templates", "caller-workflow.yml"), "utf8");

  it("templat pemanggil: @v0, branch dari {branch}, dan meneruskan DEPLOY_PORT", () => {
    assert.ok(source.includes("uses: dodi345/shiplite/.github/workflows/deploy.yml@v0\n"));
    assert.match(source, /^ {4}branches: \['\{branch\}'\]$/m);
    assert.ok(source.includes("      DEPLOY_PORT: ${{ secrets.DEPLOY_PORT }}\n"));
    // Secret yang boleh tidak ada: deploy.yml tidak mewajibkannya dan memakai 22.
    assert.match(workflow, /DEPLOY_PORT:\n\s+description: .*\n\s+required: false/);
    assert.ok(runScript("Kirim ke server").includes('PORT="${DEPLOY_PORT:-22}"'));
  });

  it("callerWorkflow mengisi branch dengan kutipan yang aman", () => {
    const body = source.replace(/^(?:#.*\n)+/, "");
    assert.equal(callerWorkflow("main"), body.replace("{branch}", "main"));
    assert.ok(callerWorkflow("main").startsWith("name: Deploy\n"));
    for (const [branch, yaml] of [
      ["master", "'master'"],
      ["true", "'true'"],
      ["a'], x: ['b", "'a''], x: \\[''b'"],
      ["$x-{{y}}", "'$x-{{y}}'"],
      ["{x}#$&", "'{x}#$&'"],
      // Karakter pola filter GitHub dicocokkan apa adanya.
      ["c++/!v1", "'c\\+\\+/\\!v1'"],
    ]) {
      assert.ok(callerWorkflow(branch ?? "").includes(`    branches: [${yaml}]\n`), branch);
    }
    for (const bad of ["", "x-${{y}}", "${{ github.token }}", "a\nb", "a\u2028b", "a\u0085b", "a\0"]) assert.throws(() => callerWorkflow(bad), /nama branch tidak valid/, JSON.stringify(bad));
  });
});

describe("templates", () => {
  it("template contoh lolos parseManifest", () => {
    const names = fs.readdirSync(path.join(root, "templates")).filter((n) => /^deploy\..+\.json$/.test(n));
    assert.deepEqual(names.sort(), ["deploy.binary.json", "deploy.bun.json", "deploy.node.json", "deploy.php.json", "deploy.python.json", "deploy.rust.json", "deploy.static.json"]);
    for (const n of names) assert.doesNotThrow(() => parseManifest(template(n)), n);
  });

  it("template PHP membawa folder yang dibutuhkan Laravel; contoh di README sama", () => {
    const { package: list } = template("deploy.php.json");
    for (const folder of ["resources", "database"]) assert.ok(list.includes(folder), folder);
    const readme = fs.readFileSync(path.join(root, "README.md"), "utf8");
    assert.ok(readme.includes(`"package": ${JSON.stringify(list).replaceAll(",", ", ")},`), JSON.stringify(list));
  });
});
