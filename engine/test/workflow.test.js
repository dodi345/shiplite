// @ts-check
// Workflow GitHub: langkah "Baca deploy.json" dijalankan sungguhan terhadap template contoh,
// dan action pihak ketiga harus dikunci ke commit.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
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
 * @returns {{ status: number | null, output: string }}
 */
function runStep(manifest) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "shiplite-wf-"));
  try {
    fs.writeFileSync(path.join(dir, "deploy.json"), JSON.stringify(manifest));
    const out = path.join(dir, "github-output");
    fs.writeFileSync(out, "");
    const r = spawnSync(process.execPath, ["--input-type=module", "-e", manifestScript()], {
      cwd: dir,
      env: { ...process.env, GITHUB_OUTPUT: out },
      encoding: "utf8",
    });
    return { status: r.status, output: fs.readFileSync(out, "utf8") };
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

/** @param {string} name */
function template(name) {
  return JSON.parse(fs.readFileSync(path.join(root, "templates", name), "utf8"));
}

describe("workflow deploy.yml: langkah Baca deploy.json", () => {
  it("app node lama: output persis node=24, sisanya kosong", () => {
    const r = runStep(template("deploy.node.json"));
    assert.equal(r.status, 0);
    assert.equal(r.output, "node=24\npython=\nphp=\ngo=\n");
  });

  it("app python: python=3.12", () => {
    const r = runStep(template("deploy.python.json"));
    assert.equal(r.status, 0);
    assert.equal(r.output, "node=\npython=3.12\nphp=\ngo=\n");
  });

  it("app php: php=8.6", () => {
    const r = runStep(template("deploy.php.json"));
    assert.equal(r.status, 0);
    assert.equal(r.output, "node=\npython=\nphp=8.6\ngo=\n");
  });

  it("app binary: go=1.27", () => {
    const r = runStep(template("deploy.binary.json"));
    assert.equal(r.status, 0);
    assert.equal(r.output, "node=\npython=\nphp=\ngo=1.27\n");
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

describe("workflow deploy.yml: action", () => {
  it("action baru dikunci ke commit", () => {
    for (const action of ["shivammathur/setup-php", "actions/setup-go"]) {
      const line = workflow.split("\n").find((l) => l.includes(`uses: ${action}@`));
      assert.ok(line, `${action} tidak dipakai`);
      assert.match(line, /@[0-9a-f]{40} # v?\d/);
    }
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

describe("templates", () => {
  it("template contoh lolos parseManifest", () => {
    const names = fs.readdirSync(path.join(root, "templates")).filter((n) => /^deploy\..+\.json$/.test(n));
    assert.deepEqual(names.sort(), ["deploy.binary.json", "deploy.node.json", "deploy.php.json", "deploy.python.json", "deploy.static.json"]);
    for (const n of names) assert.doesNotThrow(() => parseManifest(template(n)), n);
  });

  it("template PHP membawa folder yang dibutuhkan Laravel; contoh di README sama", () => {
    const { package: list } = template("deploy.php.json");
    for (const folder of ["resources", "database"]) assert.ok(list.includes(folder), folder);
    const readme = fs.readFileSync(path.join(root, "README.md"), "utf8");
    assert.ok(readme.includes(`"package": ${JSON.stringify(list).replaceAll(",", ", ")},`), JSON.stringify(list));
  });
});
