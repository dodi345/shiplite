// @ts-check
import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, describe, it, mock } from "node:test";
import { RuntimeError } from "../lib/errors.js";
import { phpPackages } from "../lib/php.js";
import {
  candidatePhp,
  installedPhp,
  installPhp,
  newerPhp,
  removePhp,
  removeUnusedFranken,
  upgradePhp,
} from "../lib/php-packages.js";
import { appPaths } from "../lib/registry.js";
import { createTestEnv, fakeApt, fakeSystem, holdLock } from "./helpers.js";

/** @type {ReturnType<typeof createTestEnv>} */
let env;
/** @type {ReturnType<typeof fakeApt>} */
let apt;
beforeEach(() => {
  env = createTestEnv();
  apt = fakeApt({ newest: { "8.3": "8.3.31", "8.4": "8.4.29" } });
});
afterEach(() => env.cleanup());

const KEY = fs.readFileSync(path.join(import.meta.dirname, "../lib/php-repository.asc"), "utf8");
const APT_GET =
  "env LC_ALL=C DEBIAN_FRONTEND=noninteractive NEEDRESTART_SUSPEND=1 apt-get -y -q -o DPkg::Lock::Timeout=600 " +
  "-o Dpkg::Options::=--force-confdef -o Dpkg::Options::=--force-confold";
const failure = (/** @type {string} */ stderr, stdout = "") => ({ status: 100, stdout, stderr });

/** @param {{ runHook?: import("./helpers.js").FakeOptions["runHook"] }} [options] runHook: sees every command before apt does */
function scene({ runHook } = {}) {
  const fake = fakeSystem({
    runHook: (cmd, args) => {
      const answer = runHook?.(cmd, args);
      if (answer !== undefined) return answer;
      // A real mask is a link to /dev/null.
      const unit = path.join(env.paths.systemdDir, args[1] ?? "");
      if (cmd === "systemctl" && args[0] === "mask") {
        fs.mkdirSync(env.paths.systemdDir, { recursive: true });
        fs.rmSync(unit, { force: true });
        fs.symlinkSync("/dev/null", unit);
      }
      if (cmd === "systemctl" && args[0] === "unmask") fs.rmSync(unit, { force: true });
      return apt.runHook(cmd, args);
    },
  });
  return { fake, ctx: { paths: env.paths, sys: fake.sys } };
}

const sourceFile = () => path.join(env.paths.aptDir, "sources.list.d", "shiplite-php.sources");
const pinFile = () => path.join(env.paths.aptDir, "preferences.d", "shiplite-php");
const maskFile = (version = "8.4") => path.join(env.paths.systemdDir, `php${version}-fpm.service`);
/** Everything Shiplite adds to the system besides packages. */
const traces = () => [env.paths.phpKeyring, sourceFile(), pinFile(), maskFile("8.3"), maskFile("8.4")].filter((file) => fs.lstatSync(file, { throwIfNoEntry: false }));
/** The owner takes away what stays after the last PHP. */
const removeRest = () => {
  apt.packages.set("libpcre2-8-0", { status: "installed", version: "10.42-4ubuntu2.2" });
  apt.packages.delete("php-common");
};
const aptFiles = () => ["sources.list.d", "preferences.d"].flatMap((dir) => fs.readdirSync(path.join(env.paths.aptDir, dir)));
/** @param {string} name @param {string} text */
const addSource = (name, text) => {
  const file = path.join(env.paths.aptDir, "sources.list.d", name);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, text);
  return file;
};
/** @param {Promise<unknown>} promise */
const messageOf = async (promise) => {
  try {
    await promise;
  } catch (error) {
    assert.ok(error instanceof RuntimeError, String(error));
    return error.message;
  }
  return assert.fail("should have failed");
};

describe("installPhp", () => {
  it("adds the key, the source, and the pin, masks the default service, and only then installs", async () => {
    /** @type {Record<string, string[]>} */
    const tracesAt = {};
    const { fake, ctx } = scene({
      runHook: (cmd, args) => {
        if (cmd === "systemctl" || args.includes("apt-get")) tracesAt[args.find((a) => ["mask", "update", "install"].includes(a)) ?? ""] = traces();
        return undefined;
      },
    });
    assert.equal(await installPhp(ctx, "8.4"), "8.4.29");

    const files = [env.paths.phpKeyring, sourceFile(), pinFile()];
    assert.deepEqual(tracesAt, { mask: files, update: [...files, maskFile()], install: [...files, maskFile()] });
    assert.deepEqual(fake.calls.filter((call) => /apt-get|systemctl/.test(call)), [
      "systemctl mask php8.4-fpm.service",
      `${APT_GET} update`,
      `${APT_GET} install --no-install-recommends --no-remove ${phpPackages("8.4").join(" ")} needrestart`,
    ]);
    // apt takes a key as text only from a file with this ending.
    assert.equal(path.basename(env.paths.phpKeyring), "shiplite-php.asc");
    assert.equal(fs.readFileSync(env.paths.phpKeyring, "utf8"), KEY);
    assert.equal(
      fs.readFileSync(sourceFile(), "utf8"),
      "Types: deb\nURIs: https://packages.sury.org/php/\nSuites: noble\nComponents: main\nArchitectures: amd64\n" +
        `Signed-By: ${env.paths.phpKeyring}\n`,
    );
    assert.equal(
      fs.readFileSync(pinFile(), "utf8"),
      "Package: *\nPin: origin packages.sury.org\nPin-Priority: 100\n\n" +
        "Package: php-common php8.* libpcre2-8-0\nPin: origin packages.sury.org\nPin-Priority: 600\n",
    );
    for (const file of files) assert.equal(fs.statSync(file).mode & 0o777, 0o644, file);
    assert.deepEqual(aptFiles().sort(), ["shiplite-php", "shiplite-php.sources"]);
  });

  it("the key in the repo is the one that was checked by hand", () => {
    const [, text = ""] = /^-----BEGIN PGP PUBLIC KEY BLOCK-----\n\n([^=-]+={0,2})\n=.{4}\n-----END PGP PUBLIC KEY BLOCK-----\n$/.exec(KEY) ?? assert.fail("not one key as text");
    const key = Buffer.from(text, "base64");
    // The same bytes as the file in the package debsuryorg-archive-keyring 2025.11.18.
    assert.equal(crypto.createHash("sha256").update(key).digest("hex"), "b486fd5488185c4c46467960fa69c53d5085fec492cf76b9eaf3db33561c9d7c");
    // The fingerprint is the sha1 of the first packet: 0x99, two bytes with its length, and the key itself.
    assert.equal(key[0], 0x99);
    const packet = key.subarray(0, 3 + key.readUInt16BE(1));
    assert.equal(crypto.createHash("sha1").update(packet).digest("hex").toUpperCase(), "15058500A0235D97F5D10063B188E2B695BD4743");
  });

  it("a second version next to the first; needrestart is installed only when it is missing", async () => {
    apt.packages.set("needrestart", { status: "installed", version: "3.6" });
    const { fake, ctx } = scene();
    await installPhp(ctx, "8.4");
    assert.equal(await installPhp(ctx, "8.3"), "8.3.31");
    assert.ok(!fake.calls.some((call) => call.includes("apt-get") && call.includes("needrestart ")), fake.calls.join("\n"));
    assert.equal(installedPhp(ctx, "8.4"), "8.4.29");
    // Another key than the one of this Shiplite version is replaced.
    fs.writeFileSync(env.paths.phpKeyring, "an older key");
    await installPhp(ctx, "8.3");
    assert.equal(fs.readFileSync(env.paths.phpKeyring, "utf8"), KEY);
  });

  it("apt would take PHP from another repository: refused before anything is installed", async () => {
    apt.origin = () => "http://archive.ubuntu.com/ubuntu";
    const { fake, ctx } = scene();
    assert.equal(
      await messageOf(installPhp(ctx, "8.3")),
      `PHP 8.3 gagal dipasang: apt tidak mengambil paket ini dari packages.sury.org: ${phpPackages("8.3").join(", ")}. ` +
        `Periksa pengaturan di ${path.join(env.paths.aptDir, "preferences.d")} dan ${path.join(env.paths.aptDir, "preferences")}`,
    );
    assert.ok(!fake.calls.some((call) => call.includes(" install ")));
    assert.deepEqual(traces(), []);
  });

  it("a package that is from another repository after the installation is an error as well", async () => {
    const { ctx } = scene();
    apt.origin = (name) => (name === "php8.3-gd" && apt.packages.has(name) ? "http://archive.ubuntu.com/ubuntu" : "https://packages.sury.org/php");
    assert.match(await messageOf(installPhp(ctx, "8.3")), /^PHP 8\.3 gagal dipasang: apt tidak mengambil paket ini dari packages\.sury\.org: php8\.3-gd\. /);
  });

  it("what counts is the version that is installed, not another one in the table", async () => {
    /** @param {string} name @param {string} table */
    const answer = (name, table) => ({ status: 0, stdout: `${name}:\n  Installed: 8.3.31-1\n  Candidate: 8.3.31-1\n  Version table:\n${table}`, stderr: "" });
    const SURY = "        600 https://packages.sury.org/php noble/main amd64 Packages\n";
    const UBUNTU = "        500 http://archive.ubuntu.com/ubuntu noble-updates/main amd64 Packages\n";
    const LOCAL = "        100 /var/lib/dpkg/status\n";
    for (const [table, accepted] of /** @type {[string, boolean][]} */ ([
      [` *** 8.3.31-1 600\n${SURY}${LOCAL}     8.3.6-0ubuntu1 500\n${UBUNTU}`, true],
      [`     8.3.32-1 600\n${SURY} *** 8.3.31-1 500\n${UBUNTU}${LOCAL}`, false],
      [` *** 8.3.31-1 100\n${LOCAL}     8.3.30-1 600\n${SURY}`, false],
      // A priority of four digits starts one column earlier.
      [` *** 8.3.31-1 1001\n       1001 https://packages.sury.org/php noble/main amd64 Packages\n${LOCAL}`, true],
      [` *** 8.3.31-1 1001\n       1001 http://archive.ubuntu.com/ubuntu noble/main amd64 Packages\n${LOCAL}     8.3.30-1 600\n${SURY}`, false],
    ])) {
      const { ctx } = scene({
        runHook: (cmd, args) => {
          if (cmd !== "apt-cache") return undefined;
          const all = args.slice(1).map((name) => answer(name, name === "php8.3-fpm" ? table : ` *** 8.3.31-1 600\n${SURY}${LOCAL}`).stdout);
          return { status: 0, stdout: all.join(""), stderr: "" };
        },
      });
      if (accepted) assert.equal(await installPhp(ctx, "8.3"), "8.3.31");
      else assert.match(await messageOf(installPhp(ctx, "8.3")), /dari packages\.sury\.org: php8\.3-fpm\. /, table);
      apt = fakeApt({ newest: { "8.3": "8.3.31", "8.4": "8.4.29" } });
    }
  });

  it("a package that fails to install: the line of dpkg with the reason", async () => {
    const { ctx } = scene();
    // dpkg writes to a terminal that apt-get gives it, so its lines end with \r\n.
    const dpkg = [
      "Setting up php8.4-fpm (8.4.29-1) ...",
      "dpkg: error processing package php8.4-fpm (--configure):",
      " installed php8.4-fpm package post-installation script subprocess returned error exit status 1",
      "dpkg: error processing package php8.4-redis (--configure):",
      " dependency problems - leaving unconfigured",
      "",
    ].join("\r\n");
    apt.fail = (sub) => (sub === "install" ? failure("E: Sub-process /usr/bin/dpkg returned an error code (1)\n", dpkg) : undefined);
    assert.equal(
      await messageOf(installPhp(ctx, "8.4")),
      "PHP 8.4 gagal dipasang: E: Sub-process /usr/bin/dpkg returned an error code (1) (dpkg: error processing package php8.4-fpm (--configure): " +
        "installed php8.4-fpm package post-installation script subprocess returned error exit status 1)",
    );
  });

  it("apt-get fails: the first E: line, no version that counts as installed, no trace; the next attempt works", async () => {
    const { ctx } = scene();
    for (const sub of ["update", "install"]) {
      apt.fail = (at) => (at === sub ? failure("W: a warning\nE: Unable to do this\nE: And more\n", "Reading package lists...\n") : undefined);
      assert.equal(await messageOf(installPhp(ctx, "8.4")), "PHP 8.4 gagal dipasang: E: Unable to do this");
      assert.equal(installedPhp(ctx, "8.4"), null);
      assert.deepEqual(traces(), [], sub);
    }
    apt.fail = () => undefined;
    assert.equal(await installPhp(ctx, "8.4"), "8.4.29");
  });

  it("a repository that apt refuses does not stay to disturb other updates, also next to PHP packages of the owner", async () => {
    for (const name of ["php8.2-fpm", "php8.4-cli"]) apt.packages.set(name, { status: "installed", version: "8.4.1-1+deb.sury.org+1" });
    const { ctx } = scene();
    apt.fail = (sub) => (sub === "update" ? failure("E: The repository 'https://packages.sury.org/php noble InRelease' is not signed.\n") : undefined);
    assert.match(await messageOf(installPhp(ctx, "8.4")), /is not signed\.$/);
    assert.deepEqual(traces(), []);
    // Nor next to a library from there that the owner has installed.
    apt = fakeApt();
    apt.packages.set("libpcre2-8-0", { status: "installed", version: "10.49-1+debsuryorg24.04.1+1" });
    const other = scene();
    apt.fail = (sub) => (sub === "update" ? failure("E: The repository 'https://packages.sury.org/php noble InRelease' is not signed.\n") : undefined);
    await messageOf(installPhp(other.ctx, "8.4"));
    assert.deepEqual(traces(), []);
    assert.deepEqual(other.fake.logs, ["Memasang PHP 8.4 dari packages.sury.org"]);
    apt = fakeApt({ newest: { "8.3": "8.3.31", "8.4": "8.4.29" } });
    // With another version of Shiplite on the server it was there before, and that version still needs it.
    apt.fail = () => undefined;
    await installPhp(ctx, "8.3");
    apt.fail = (sub) => (sub === "update" ? failure("E: The repository 'https://packages.sury.org/php noble InRelease' is not signed.\n") : undefined);
    await messageOf(installPhp(ctx, "8.4"));
    assert.ok(fs.existsSync(sourceFile()));
  });

  it("the repository does not answer: apt-get only warns, but Ubuntu's own PHP 8.3 is not taken instead", async () => {
    const { fake, ctx } = scene();
    const warning = "W: Failed to fetch https://packages.sury.org/php/dists/noble/InRelease  Could not resolve 'packages.sury.org'";
    apt.fail = (sub) => (sub === "update" ? { status: 0, stdout: "", stderr: `${warning}\nW: Some index files failed to download.\n` } : undefined);
    assert.equal(await messageOf(installPhp(ctx, "8.3")), `PHP 8.3 gagal dipasang: daftar paket packages.sury.org tidak dapat diambil (${warning})`);
    assert.ok(!fake.calls.some((call) => call.includes(" install ")));
    assert.deepEqual(traces(), []);
    // Another repository of the server that does not answer is no reason to stop.
    const other = "W: Failed to fetch https://example.test/dists/noble/InRelease  Could not connect\n";
    apt.fail = (sub) => (sub === "update" ? { status: 0, stdout: "", stderr: other } : undefined);
    assert.equal(await installPhp(ctx, "8.3"), "8.3.31");
  });

  it("packages that stay half installed keep the mask and the repository, and are not a version", async () => {
    const { ctx } = scene();
    apt.fail = (sub) => {
      if (sub !== "install") return undefined;
      apt.packages.set("php8.4-fpm", { status: "half-configured", version: "8.4.29-1" });
      apt.packages.set("php8.4-cli", { status: "installed", version: "8.4.29-1" });
      return failure("E: Sub-process /usr/bin/dpkg returned an error code (1)\n");
    };
    assert.match(await messageOf(installPhp(ctx, "8.4")), /returned an error code \(1\)$/);
    assert.equal(installedPhp(ctx, "8.4"), null);
    assert.deepEqual(traces(), [env.paths.phpKeyring, sourceFile(), pinFile(), maskFile()]);
    apt.fail = () => undefined;
    assert.equal(await installPhp(ctx, "8.4"), "8.4.29");
  });

  it("a first installation that fails after it has replaced a library of the system: the repository stays, and the log says why", async () => {
    const { fake, ctx } = scene();
    apt.fail = (sub) => {
      if (sub !== "install") return undefined;
      apt.packages.set("libpcre2-8-0", { status: "installed", version: "10.49-1+debsuryorg24.04.1+1" });
      return failure("E: Sub-process /usr/bin/dpkg returned an error code (1)\n");
    };
    await messageOf(installPhp(ctx, "8.4"));
    const repository = [env.paths.phpKeyring, sourceFile(), pinFile()];
    assert.deepEqual(traces(), repository);
    assert.match(fake.logs.at(-1) ?? "", /^Sumber paket packages\.sury\.org tidak dihapus, karena paket dari sana masih terpasang \(libpcre2-8-0\)/);
    // Also when the next attempt gets no answer from the repository: it was there before.
    apt.fail = (sub) => (sub === "update" ? failure("E: The repository 'https://packages.sury.org/php noble InRelease' is not signed.\n") : undefined);
    await messageOf(installPhp(ctx, "8.4"));
    assert.deepEqual(traces(), repository);
  });

  it("apt-get succeeds, but a package is missing afterwards: not installed", async () => {
    const { ctx } = scene({
      runHook: (cmd, args) => {
        if (!args.includes("install")) return undefined;
        apt.runHook(cmd, args);
        apt.packages.delete("php8.4-redis");
        return { status: 0, stdout: "", stderr: "" };
      },
    });
    assert.equal(await messageOf(installPhp(ctx, "8.4")), "PHP 8.4 gagal dipasang: paketnya belum lengkap sesudah apt-get install");
  });

  it("an installation that was cut off before is finished first, once", async () => {
    const { fake, ctx } = scene();
    const cutOff = "E: dpkg was interrupted, you must manually run 'sudo dpkg --configure -a' to correct the problem. \n";
    const configure = "env LC_ALL=C DEBIAN_FRONTEND=noninteractive NEEDRESTART_SUSPEND=1 dpkg --force-confdef --force-confold --configure -a";
    apt.fail = (sub) => (sub === "install" && !fake.calls.includes(configure) ? failure(cutOff) : undefined);
    assert.equal(await installPhp(ctx, "8.4"), "8.4.29");
    apt.fail = (sub) => (sub === "install" ? failure(cutOff) : undefined);
    fake.calls.length = 0;
    assert.match(await messageOf(installPhp(ctx, "8.3")), /^PHP 8\.3 gagal dipasang: E: dpkg was interrupted/);
    assert.equal(fake.calls.filter((call) => call === configure).length, 1);
  });

  it("waits while another program uses apt, and says so when that takes too long", async () => {
    const { fake, ctx } = scene();
    const busy = failure("E: Could not get lock /var/lib/apt/lists/lock. It is held by process 812 (apt-get)\nE: Unable to lock directory\n");
    let left = 3;
    apt.fail = (sub) => (sub === "update" && left-- > 0 ? busy : undefined);
    assert.equal(await installPhp(ctx, "8.4"), "8.4.29");
    assert.equal(fake.calls.filter((call) => call.endsWith(" update")).length, 4);
    apt.fail = () => busy;
    assert.equal(
      await messageOf(installPhp(ctx, "8.3")),
      "PHP 8.3 gagal dipasang: E: Could not get lock /var/lib/apt/lists/lock. It is held by process 812 (apt-get) " +
        "(apt sedang dipakai program lain; coba lagi beberapa menit lagi)",
    );
    assert.equal(installedPhp(ctx, "8.4"), "8.4.29");
  });

  it("a package that would have to go is named", async () => {
    const { ctx } = scene();
    apt.fail = (sub) =>
      sub === "install"
        ? failure("E: Packages need to be removed but remove is disabled.\n", "The following packages will be REMOVED:\n  libfoo1 bar\nThe following NEW packages will be installed:\n  php8.4-cli\n")
        : undefined;
    assert.equal(
      await messageOf(installPhp(ctx, "8.4")),
      "PHP 8.4 gagal dipasang: E: Packages need to be removed but remove is disabled. (paket yang harus dihapus: libfoo1 bar)",
    );
  });

  it("a default service that somebody uses already is not masked", async () => {
    apt.packages.set("php8.4-fpm", { status: "installed", version: "8.4.20-1" });
    const { fake, ctx } = scene();
    await installPhp(ctx, "8.4");
    assert.deepEqual(traces(), [env.paths.phpKeyring, sourceFile(), pinFile()]);
    assert.ok(fake.logs.includes("! php8.4-fpm.service sudah ada di server ini sebelum Shiplite memasang PHP 8.4, jadi layanan itu dibiarkan."), fake.logs.join("\n"));
  });
});

describe("another PHP repository on the server", () => {
  const SURY = [
    ["sury.list", "deb [signed-by=/usr/share/keyrings/sury.gpg] https://packages.sury.org/php/ noble main\n"],
    ["sury.list", "# note\ndeb-src https://packages.sury.org/php noble main\ndeb http://packages.sury.org/php noble main # x\n"],
    ["php.sources", "Types: deb\nURIs: https://packages.sury.org/php/\nSuites: noble\nComponents: main\nSigned-By: /x.gpg\n"],
    ["php.sources", "Types: deb\nURIs: https://example.test/\nSuites: noble\n\n# mine\nEnabled: yes\nTypes: deb deb-src\nSuites: jammy noble\nURIs: https://example.test/\n https://packages.sury.org/php/\n"],
  ];
  it("the same repository: that file is used, and Shiplite adds only its pin", async () => {
    for (const [name = "", text = ""] of SURY) {
      const { fake, ctx } = scene();
      // One of ours that was there before would make every apt-get fail.
      addSource("shiplite-php.sources", "Types: deb\n");
      fs.mkdirSync(path.dirname(env.paths.phpKeyring), { recursive: true });
      fs.writeFileSync(env.paths.phpKeyring, KEY);
      const file = addSource(name, text);
      assert.equal(await installPhp(ctx, "8.4"), "8.4.29");
      assert.deepEqual(traces(), [pinFile(), maskFile()], text);
      assert.match(fs.readFileSync(pinFile(), "utf8"), /^Package: php-common php8\.\* libpcre2-8-0\nPin: origin packages\.sury\.org\nPin-Priority: 600$/m);
      assert.ok(fake.logs.includes(`! ${file} sudah berisi repositori packages.sury.org, jadi berkas itu yang dipakai.`), fake.logs.join("\n"));
      removePhp(ctx, "8.4");
      assert.deepEqual(traces(), [pinFile()]);
      removeRest();
      removePhp(ctx, "8.4");
      assert.deepEqual(traces(), []);
      assert.equal(fs.readFileSync(file, "utf8"), text);
      fs.rmSync(file);
    }
  });

  it("the key of Shiplite stays while another source is signed by it", async () => {
    const { ctx } = scene();
    await installPhp(ctx, "8.4");
    // The owner made a source of their own from it, also one that is not for PHP.
    const files = [
      addSource("sury.sources", fs.readFileSync(sourceFile(), "utf8")),
      addSource("nginx.list", `deb [signed-by=${env.paths.phpKeyring}] https://packages.sury.org/nginx/ noble main\n`),
    ];
    await installPhp(ctx, "8.3");
    assert.deepEqual(traces(), [env.paths.phpKeyring, pinFile(), maskFile("8.3"), maskFile("8.4")]);
    removePhp(ctx, "8.3");
    removeRest();
    removePhp(ctx, "8.4");
    assert.deepEqual(traces(), [env.paths.phpKeyring]);
    for (const file of files) fs.rmSync(file);
    await installPhp(ctx, "8.4");
    removeRest();
    removePhp(ctx, "8.4");
    assert.deepEqual(traces(), []);
  });

  it("one that is switched off or for another Ubuntu does not count", async () => {
    const OFF = [
      ["sury.list", "# deb https://packages.sury.org/php/ noble main\n"],
      ["sury.list", "deb-src https://packages.sury.org/php/ noble main\n"],
      ["sury.list.save", "deb https://packages.sury.org/php/ noble main\n"],
      ["php.sources", "Enabled: no\nTypes: deb\nURIs: https://packages.sury.org/php/\nSuites: noble\nComponents: main\n"],
      ["nginx.list", "deb https://packages.sury.org/nginx/ noble main\n"],
    ];
    for (const [name = "", text = ""] of OFF) {
      const { fake, ctx } = scene();
      const file = addSource(name, text);
      await installPhp(ctx, "8.4");
      assert.ok(fs.existsSync(sourceFile()), text);
      assert.deepEqual(fake.logs.filter((line) => line.startsWith("!")), []);
      fs.rmSync(file);
      removePhp(ctx, "8.4");
    }
  });

  it("another one: a warning, and the installation goes on", async () => {
    const { fake, ctx } = scene();
    const file = addSource("ondrej-ubuntu-php-noble.sources", "Types: deb\nURIs: https://ppa.launchpadcontent.net/ondrej/php/ubuntu/\nSuites: noble\nComponents: main\n");
    assert.equal(await installPhp(ctx, "8.4"), "8.4.29");
    assert.ok(fs.existsSync(sourceFile()));
    assert.ok(fake.logs.includes(`! ${file} berisi repositori PHP lain. PHP untuk aplikasi diambil dari packages.sury.org.`), fake.logs.join("\n"));
  });
});

describe("installedPhp and candidatePhp", () => {
  it("installedPhp needs every package of the version", () => {
    apt = fakeApt({ installed: ["8.4.28"] });
    const { ctx } = scene();
    assert.equal(installedPhp(ctx, "8.4"), "8.4.28");
    assert.equal(installedPhp(ctx, "8.3"), null);
    for (const name of phpPackages("8.4")) {
      const known = apt.packages.get(name) ?? assert.fail(name);
      apt.packages.delete(name);
      assert.equal(installedPhp(ctx, "8.4"), null, name);
      for (const status of ["config-files", "half-installed", "unpacked", "half-configured", "triggers-awaited"]) {
        apt.packages.set(name, { ...known, status });
        assert.equal(installedPhp(ctx, "8.4"), null, `${name} ${status}`);
      }
      apt.packages.set(name, known);
    }
    assert.equal(installedPhp(ctx, "8.4"), "8.4.28");
  });

  it("candidatePhp: what apt would install, in any language; null when it knows none", () => {
    const { ctx } = scene();
    assert.equal(candidatePhp(ctx, "8.4"), "8.4.29");
    assert.equal(candidatePhp(ctx, "8.5"), null);
    const answers = [
      ["php8.4-fpm:\n  Terpasang: (tidak ada)\n  Kandidat: 1:8.4.29-1+0~x\n  Tabel versi:\n", "8.4.29"],
      ["php8.4-fpm:\n Installé : 8.4.28-1\n Candidat : 8.4.29-1\n Table de version :\n", "8.4.29"],
      ["php8.4-fpm:\n  Installed: 8.4.28-1\n  Candidate: (none)\n  Version table:\n", null],
      ["", null],
    ];
    for (const [stdout, expected] of answers) {
      const other = scene({ runHook: (cmd) => (cmd === "apt-cache" ? { status: 0, stdout: stdout ?? "", stderr: "" } : undefined) });
      assert.equal(candidatePhp(other.ctx, "8.4"), expected);
    }
  });
});

describe("newerPhp and upgradePhp", () => {
  it("newerPhp asks the repository; upgradePhp updates only the packages of that version", async () => {
    apt = fakeApt({ installed: ["8.3.30", "8.4.28"], newest: { "8.3": "8.3.31", "8.4": "8.4.28" } });
    const { fake, ctx } = scene();
    assert.equal(await newerPhp(ctx, "8.4"), false);
    apt.newest["8.4"] = "8.4.29";
    assert.equal(await newerPhp(ctx, "8.4"), true);
    assert.equal(fake.calls.filter((call) => call === `${APT_GET} update`).length, 2);
    assert.ok(!fake.calls.some((call) => call.startsWith("env ") && call.includes(" install ")), "nothing is installed yet");
    assert.equal(await upgradePhp(ctx, "8.4"), "8.4.29");
    const names = [...phpPackages("8.4"), "php8.4-common"].join(" ");
    assert.equal(fake.calls.filter((call) => call.startsWith("env ")).at(-1), `${APT_GET} install --only-upgrade --no-install-recommends --no-remove ${names}`);
    assert.equal(installedPhp(ctx, "8.3"), "8.3.30");
  });

  it("a repository that does not answer is not the same as nothing newer", async () => {
    apt = fakeApt({ installed: ["8.4.28"], newest: { "8.4": "8.4.28" } });
    const { ctx } = scene();
    apt.fail = (sub) => (sub === "update" ? { status: 0, stdout: "", stderr: "W: Failed to fetch https://packages.sury.org/php/dists/noble/InRelease  x\n" } : undefined);
    assert.match(await messageOf(newerPhp(ctx, "8.4")), /^PHP 8\.4 gagal diperbarui: daftar paket packages\.sury\.org tidak dapat diambil/);
    apt.fail = (sub) => (sub === "install" ? failure("E: No space left on device\n") : undefined);
    assert.equal(await messageOf(upgradePhp(ctx, "8.4")), "PHP 8.4 gagal diperbarui: E: No space left on device");
    assert.equal(installedPhp(ctx, "8.4"), "8.4.28");
  });
});

describe("removePhp", () => {
  const STAYS =
    "Sumber paket packages.sury.org tidak dihapus, karena paket dari sana masih terpasang (libpcre2-8-0, php-common) dan pembaruan keamanannya hanya datang dari sumber itu.";

  it("removes only the packages of that version; repository, pin, and key stay as long as a package from there does", async () => {
    const { fake, ctx } = scene();
    await installPhp(ctx, "8.3");
    await installPhp(ctx, "8.4");
    fake.calls.length = 0;
    fake.logs.length = 0;
    assert.equal(removePhp(ctx, "8.4"), true);
    const names = [...phpPackages("8.4"), "php8.4-common"].join(" ");
    assert.deepEqual(fake.calls.filter((call) => call.startsWith("env ")), [`${APT_GET} remove --no-auto-remove ${names}`]);
    assert.equal(installedPhp(ctx, "8.4"), null);
    assert.equal(installedPhp(ctx, "8.3"), "8.3.31");
    assert.deepEqual(traces(), [env.paths.phpKeyring, sourceFile(), pinFile(), maskFile("8.3")]);
    assert.deepEqual(fake.logs, []);
    const repository = [env.paths.phpKeyring, sourceFile(), pinFile()];
    assert.equal(removePhp(ctx, "8.3"), true);
    assert.deepEqual(traces(), repository);
    assert.deepEqual(fake.logs, [STAYS]);
    apt.packages.delete("php-common");
    assert.equal(removePhp(ctx, "8.3"), false);
    assert.deepEqual(traces(), repository);
    assert.equal(fake.logs[1], STAYS.replace(", php-common", ""));
    removeRest();
    assert.equal(removePhp(ctx, "8.3"), false);
    assert.deepEqual(traces(), []);
    assert.equal(fake.logs.length, 2);
  });

  it("which packages are from there is in their version, so no network and no list of apt is needed", async () => {
    for (const [version, stays] of /** @type {[string, boolean][]} */ ([
      ["10.49-1+debsuryorg24.04.1+1", true],
      ["1:2+0~20260902.19+ubuntu24.04~1.gbpa66467", true],
      ["10.42-4ubuntu2.2", false],
      // The PPA of the same maintainer is another repository.
      ["10.44-1+ubuntu24.04.1+deb.sury.org+1", false],
    ])) {
      const { ctx } = scene({ runHook: (cmd) => (cmd === "apt-cache" && removing ? { status: 100, stdout: "", stderr: "E: no lists\n" } : undefined) });
      let removing = false;
      await installPhp(ctx, "8.4");
      removing = true;
      removeRest();
      apt.packages.set("libpcre2-8-0", { status: "installed", version });
      removePhp(ctx, "8.4");
      assert.equal(traces().length, stays ? 3 : 0, version);
      // Only its settings are left.
      apt.packages.set("libpcre2-8-0", { status: "config-files", version });
      removePhp(ctx, "8.4");
      assert.deepEqual(traces(), [], version);
    }
  });

  it("dpkg gives no answer: nothing is taken away", async () => {
    let broken = false;
    const { fake, ctx } = scene({ runHook: (cmd, args) => (broken && cmd === "dpkg-query" && args.at(-1) === "*" ? { status: 2, stdout: "", stderr: "dpkg-query: error" } : undefined) });
    await installPhp(ctx, "8.4");
    removeRest();
    broken = true;
    fake.logs.length = 0;
    removePhp(ctx, "8.4");
    assert.deepEqual(traces(), [env.paths.phpKeyring, sourceFile(), pinFile()]);
    assert.deepEqual(fake.logs, []);
  });

  it("refuses when a package that is not PHP would go as well", async () => {
    const { fake, ctx } = scene();
    await installPhp(ctx, "8.4");
    apt.dependants = ["phpmyadmin"];
    fake.calls.length = 0;
    assert.throws(() => removePhp(ctx, "8.4"), /^RuntimeError: PHP 8\.4 gagal dihapus: masih diperlukan paket lain \(phpmyadmin\)$/);
    assert.ok(!fake.calls.some((call) => call.startsWith("env ")));
    assert.equal(installedPhp(ctx, "8.4"), "8.4.29");
  });

  it("apt-get fails: the packages, the mask, and the repository stay", async () => {
    const { ctx } = scene();
    await installPhp(ctx, "8.4");
    apt.fail = (sub, args) => (sub === "remove" && !args.includes("-s") ? failure("E: Could not get lock /var/lib/dpkg/lock-frontend. It is held by process 9 (unattended-upgr)\n") : undefined);
    assert.throws(() => removePhp(ctx, "8.4"), /^RuntimeError: PHP 8\.4 gagal dihapus: E: Could not get lock .*\(apt sedang dipakai program lain; coba lagi beberapa menit lagi\)$/);
    assert.equal(traces().length, 4);
  });
});

describe("removeUnusedFranken", () => {
  /** @param {string} unit @param {string} text */
  const dropIn = (unit, text) => {
    const file = path.join(env.paths.systemdDir, `${unit}.service.d`, "10-deploy.conf");
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, text);
    return file;
  };
  const home = () => path.join(env.paths.runtimes, "php");
  beforeEach(() => {
    fs.mkdirSync(path.join(home(), "8.6.0-frankenphp1.14.0"), { recursive: true });
    fs.writeFileSync(path.join(home(), "8.6.0-frankenphp1.14.0", "frankenphp"), "");
    fs.symlinkSync("8.6.0-frankenphp1.14.0", path.join(home(), "8.6"));
    fs.mkdirSync(path.join(env.paths.runtimes, "node", "24.1.0"), { recursive: true });
  });

  it("stays while an app or a worker starts it, and goes with the last one", () => {
    const { fake, ctx } = scene();
    const app = dropIn("app@toko", `[Service]\nExecStart=${home()}/8.6/frankenphp run\n`);
    const worker = dropIn("app-worker@blog:queue", `[Service]\nExecStart=${home()}/8.6/php artisan queue:work\n`);
    dropIn("app@api", `[Service]\nExecStart=${env.paths.runtimes}/node/24/bin/node server.js\n`);
    removeUnusedFranken(ctx);
    fs.writeFileSync(app, "[Service]\nExecStart=/usr/bin/php8.6 server.php\n");
    removeUnusedFranken(ctx);
    assert.deepEqual(fs.readdirSync(home()).sort(), ["8.6", "8.6.0-frankenphp1.14.0"]);
    assert.deepEqual(fake.logs, []);

    fs.writeFileSync(worker, "[Service]\nExecStart=/usr/bin/php8.6 artisan queue:work\n");
    removeUnusedFranken(ctx);
    assert.equal(fs.existsSync(home()), false);
    assert.ok(fs.existsSync(path.join(env.paths.runtimes, "node", "24.1.0")));
    assert.deepEqual(fake.logs, ["FrankenPHP dihapus: tidak ada lagi aplikasi yang memakainya."]);
    removeUnusedFranken(ctx);
    assert.equal(fake.logs.length, 1);
  });

  it("stays while an app is being deployed: that can still go back to it", () => {
    const { ctx } = scene();
    const app = appPaths(env.paths, "toko");
    fs.mkdirSync(app.dir, { recursive: true });
    fs.writeFileSync(app.registration, "{}");
    dropIn("app@toko", "[Service]\nExecStart=/bin/bash /srv/apps/toko/current/.shiplite/php-serve\n");
    const release = holdLock(app.lock, "deploy");
    removeUnusedFranken(ctx);
    assert.ok(fs.existsSync(home()));
    release();
    removeUnusedFranken(ctx);
    assert.equal(fs.existsSync(home()), false);
  });

  it("a setting that cannot be read keeps it: the caller goes on, and only the journal names the file", () => {
    const { fake, ctx } = scene();
    const file = dropIn("app@toko", "[Service]\n");
    /** @type {string[]} */
    const journal = [];
    /** @type {typeof ctx.sys.run} */
    const run = (cmd, args, opts) => {
      if (cmd === "logger") journal.push([...args, opts?.input ?? ""].join(" "));
      return ctx.sys.run(cmd, args, opts);
    };
    const read = fs.readFileSync;
    const broken = mock.method(fs, "readFileSync", (/** @type {Parameters<typeof read>} */ ...args) => {
      if (args[0] === file) throw new Error(`EACCES: permission denied, open '${file}'`);
      return read(...args);
    });
    try {
      removeUnusedFranken({ ...ctx, sys: { ...ctx.sys, run } });
    } finally {
      broken.mock.restore();
    }
    assert.ok(fs.existsSync(home()));
    // The log of a deployment is read by the members of one space, and the file belongs to an app of any space.
    assert.deepEqual(fake.logs, ["! FrankenPHP belum dapat dihapus: penyebabnya ada di jurnal server (journalctl -t shiplite)."]);
    assert.deepEqual(journal, [`-t shiplite [php] FrankenPHP: EACCES: permission denied, open '${file}'\n`]);
  });

  it("an app folder without 10-deploy.conf does not count", () => {
    const { ctx } = scene();
    fs.mkdirSync(path.join(env.paths.systemdDir, "app@toko.service.d"), { recursive: true });
    removeUnusedFranken(ctx);
    assert.equal(fs.existsSync(home()), false);
  });
});
