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
      assert.ok(r.stderr.includes(`deploy.json ${field}: mis. "${example}"`), r.stderr);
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
