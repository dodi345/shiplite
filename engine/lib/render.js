// @ts-check
// Config Caddy dan drop-in systemd dari manifest yang sudah divalidasi (lib/manifest.js).

import path from "node:path";
import { isService, pathsOf } from "./manifest.js";
import { phpBinary } from "./runtime.js";

/** @typedef {import("./manifest.js").Manifest} Manifest */

const HEADER = (/** @type {string} */ name) =>
  `# Shiplite: dibuat otomatis dari deploy.json app "${name}". Jangan diedit manual.\n`;

/**
 * @param {Manifest} manifest
 * @param {string} currentDir path absolut ke /srv/apps/<name>/current
 * @returns {string | null} null = app tanpa domain (tidak punya situs Caddy)
 */
export function renderCaddySite(manifest, currentDir) {
  if (manifest.domains.length === 0) return null;
  const redirects = manifest.redirect_www ? manifest.domains.filter((d) => d.startsWith("www.")) : [];
  const primary = manifest.domains.filter((d) => !redirects.includes(d));
  const lines = [HEADER(manifest.name).trimEnd()];
  // Only www. is left when the domain itself is shared with another app (sites.js).
  if (primary.length > 0) lines.push(`${primary.join(", ")} {`, ...siteLines(manifest, currentDir), "}", "");
  for (const www of redirects) lines.push(`${www} {`, `\tredir https://${www.slice(4)}{uri} permanent`, "}", "");
  return lines.join("\n");
}

/** Everything between the braces. @param {Manifest} manifest @param {string} currentDir */
function siteLines(manifest, currentDir) {
  const lines = ["\tencode zstd gzip", "\theader -Server"];
  if (isService(manifest)) lines.push(...proxyLines(manifest.port));
  else {
    const { matchers, route, errors } = renderStaticBody(manifest, currentDir);
    lines.push(...matchers, ...route, ...errors);
  }
  return lines;
}

/**
 * X-Real-IP = IP asli pengunjung versi Caddy ({client_ip}, lihat trusted_proxies di Caddyfile utama), selalu ditimpa
 * sehingga tidak bisa dipalsukan pengunjung.
 * @param {number} port
 */
const proxyLines = (port) => [`\treverse_proxy 127.0.0.1:${port} {`, "\t\theader_up X-Real-IP {client_ip}", "\t}"];

/** Second line of a shared site: which domain it is for. */
const DOMAIN_LINE = "# domain: ";
const APPS_LINE = "# apps: ";

/** @param {string} domain @param {Manifest[]} apps */
const sharedHeader = (domain, apps) => [
  "# Shiplite: dibuat otomatis dari deploy.json aplikasi di bawah ini. Jangan diedit manual.",
  `${DOMAIN_LINE}${domain}`,
  `${APPS_LINE}${apps.map((app) => app.name).join(" ")}`,
];

/** What a shared site is about, from its first lines; null = not one of ours. @param {string} text */
export function readSharedSite(text) {
  const [, domain, apps] = text.split("\n", 3);
  if (!domain?.startsWith(DOMAIN_LINE) || !apps?.startsWith(APPS_LINE)) return null;
  return { domain: domain.slice(DOMAIN_LINE.length), apps: apps.slice(APPS_LINE.length).split(" ") };
}

/**
 * The site of a domain that several apps answer: each its own part, and one of them the rest. Parts never overlap
 * (conflicts in manifest.js), so their order does not matter. The address is passed on unchanged.
 * @param {string} domain
 * @param {{ manifest: Manifest, currentDir: string }[]} members
 * @returns {string}
 */
export function renderSharedSite(domain, members) {
  const header = sharedHeader(domain, members.map(({ manifest }) => manifest));
  const main = members.find(({ manifest }) => pathsOf(manifest).length === 0);
  if (main?.manifest.redirect_www && domain.startsWith("www.")) {
    return `${[...header, `${domain} {`, `\tredir https://${domain.slice(4)}{uri} permanent`, "}"].join("\n")}\n`;
  }
  /** @type {string[]} */
  const matchers = [];
  /** @type {string[]} */
  const handles = [];
  /** @type {string[]} */
  let errors = [];
  const indented = (/** @type {string[]} */ lines) => lines.map((line) => `\t${line}`);
  for (const { manifest } of members) {
    if (!isService(manifest) || pathsOf(manifest).length === 0) continue;
    // "@app-" keeps the name apart from the matchers of a static site.
    matchers.push(`\t@app-${manifest.name} path ${manifest.paths.flatMap((path) => [path, `${path}/*`]).join(" ")}`);
    handles.push(`\thandle @app-${manifest.name} {`, ...indented(proxyLines(manifest.port)), "\t}");
  }
  if (main === undefined) handles.push("\thandle {", "\t\trespond 404", "\t}");
  else if (isService(main.manifest)) handles.push("\thandle {", ...indented(proxyLines(main.manifest.port)), "\t}");
  else {
    const site = renderStaticBody(main.manifest, main.currentDir);
    matchers.push(...site.matchers);
    handles.push("\thandle {", ...indented(site.route), "\t}");
    // Only for a 404 of the static site: an answer of an app is not an error of Caddy, whatever its status.
    errors = site.errors;
  }
  return `${[...header, `${domain} {`, "\tencode zstd gzip", "\theader -Server", ...matchers, ...handles, ...errors, "}"].join("\n")}\n`;
}

/** Page of a frozen space. No braces or backticks: Caddy reads those. It says nothing about the reason or the owner. */
const FROZEN_PAGE = [
  '<!doctype html><html lang="id"><head><meta charset="utf-8">',
  '<meta name="viewport" content="width=device-width, initial-scale=1"><meta name="robots" content="noindex">',
  "<title>Situs sedang tidak tersedia</title></head>",
  '<body style="margin:0;padding:20vh 24px 0;font:16px/1.6 system-ui,sans-serif;text-align:center;color:#171717;background:#fff">',
  '<h1 style="font-size:24px">Situs ini sedang tidak tersedia</h1>',
  "<p>Layanan dihentikan untuk sementara. Silakan coba lagi nanti.</p></body></html>",
].join("");

/**
 * The site of an app whose space is frozen: every domain, www too, answers 503. They stay in Caddy, and so do their
 * certificates.
 * @param {Manifest} manifest
 * @returns {string | null} null = no domains
 */
export function renderFrozenSite(manifest) {
  if (manifest.domains.length === 0) return null;
  return `${HEADER(manifest.name)}${frozenLines(manifest.domains).join("\n")}\n`;
}

/** The same for one domain that several apps answer. @param {string} domain @param {Manifest[]} apps */
export const renderFrozenShared = (domain, apps) => `${[...sharedHeader(domain, apps), ...frozenLines([domain])].join("\n")}\n`;

/** Whether a site answers with the page of a frozen space. @param {string} text */
export const isFrozenSite = (text) => text.includes(FROZEN_PAGE);

/** @param {string[]} domains */
function frozenLines(domains) {
  return [
    `${domains.join(", ")} {`,
    "\theader -Server",
    '\theader Content-Type "text/html; charset=utf-8"',
    '\theader Cache-Control "no-store"',
    `\trespond \`${FROZEN_PAGE}\` 503`,
    "}",
  ];
}

/**
 * Isi blok situs statis. Semua langkah dibungkus `route` supaya urutannya persis seperti
 * tertulis (Caddy biasanya mengurutkan directive sendiri). Nilai sudah divalidasi manifest.js.
 * @param {import("./manifest.js").StaticManifest} m
 * @param {string} currentDir
 * @returns {{ matchers: string[], route: string[], errors: string[] }} errors: for the whole site, outside any `handle`
 */
function renderStaticBody(m, currentDir) {
  const root = m.root === "." ? currentDir : `${currentDir}/${m.root}`;
  /** @type {string[]} */
  const matchers = [];
  /** @type {string[]} */
  const route = [];
  const headerBlock = (/** @type {string} */ indent) =>
    Object.keys(m.headers).length === 0
      ? []
      : [`${indent}header {`, ...Object.entries(m.headers).map(([k, v]) => `${indent}\t${k} "${v}"`), `${indent}}`];

  route.push(...headerBlock("\t\t"));

  // Cache: aset ber-hash disimpan setahun; selain itu selalu dicek ulang (304 kalau tidak berubah),
  // supaya pengunjung langsung mendapat versi baru setelah deploy.
  if (m.immutable.length > 0) {
    matchers.push(`\t@immutable path ${m.immutable.join(" ")}`, `\t@revalidate not path ${m.immutable.join(" ")}`);
    route.push('\t\theader @immutable Cache-Control "public, max-age=31536000, immutable"');
    route.push('\t\theader @revalidate Cache-Control "no-cache"');
  } else {
    route.push('\t\theader Cache-Control "no-cache"');
  }

  Object.entries(m.file_headers).forEach(([path, headers], i) => {
    matchers.push(`\t@file${i} path ${path}`);
    // ">" = ditulis saat respons dikirim, jadi menimpa header dari file_server (mis. Content-Type).
    for (const [k, v] of Object.entries(headers)) route.push(`\t\theader @file${i} >${k} "${v}"`);
  });

  m.redirects.forEach((r, i) => {
    const conditions = [`path ${r.from}`];
    if (r.when !== null && "cookie" in r.when) {
      conditions.push(`expression \`{http.request.cookie.${r.when.cookie.name}} == "${r.when.cookie.value}"\``);
    } else if (r.when !== null && "header" in r.when) {
      conditions.push(`header ${r.when.header.name} ${r.when.header.prefix}*`);
    }
    matchers.push(`\t@redirect${i} {`, ...conditions.map((c) => `\t\t${c}`), "\t}");
    route.push(`\t\tredir @redirect${i} ${r.to} ${r.status}`);
  });

  route.push(`\t\troot * ${root}`);
  if (m.spa) route.push("\t\ttry_files {path} /index.html");
  else if (m.clean_urls) route.push("\t\ttry_files {path} {path}.html {path}/index.html");
  route.push("\t\tfile_server");

  /** @type {string[]} */
  const errors = [];
  if (m.not_found.length > 0) {
    // Satu matcher per awalan, saling lepas (awalan yang lebih panjang dikecualikan dari yang pendek).
    errors.push("\thandle_errors {");
    m.not_found.forEach((entry, i) => {
      const longer = m.not_found.slice(0, i).map((e) => `${e.prefix}*`);
      errors.push(
        `\t\t@notfound${i} {`,
        "\t\t\texpression `{err.status_code} == 404`",
        `\t\t\tpath ${entry.prefix}*`,
        ...(longer.length > 0 ? [`\t\t\tnot path ${longer.join(" ")}`] : []),
        "\t\t}",
        `\t\thandle @notfound${i} {`,
        ...headerBlock("\t\t\t"),
        '\t\t\theader Cache-Control "no-cache"',
        `\t\t\troot * ${root}`,
        `\t\t\trewrite * /${entry.file}`,
        "\t\t\tfile_server",
        "\t\t}",
      );
    });
    errors.push("\t}");
  }
  return { matchers, route: ["\troute {", ...route, "\t}"], errors };
}

/**
 * Baris Environment= per tipe app, dipakai bersama oleh drop-in app dan worker.
 * Python: dependency dari folder vendor/ di release (PYTHONPATH relatif terhadap WorkingDirectory,
 * dijadikan absolut oleh Python saat start, jadi proses tetap memakai release-nya sendiri), log langsung
 * ke journald, tanpa menulis .pyc (folder release read-only), dan MALLOC_ARENA_MAX=2: server Python
 * ber-thread (gunicorn --threads) tidak menimbun memori per thread (diukur: puncak 440 → 365 MB untuk
 * 3 gambar 12 MP).
 * PHP: PHP_BINARY is the PHP CLI of the app's version (phpBinary in runtime.js), which Symfony and Laravel use to start PHP
 * themselves. PHPRC: every PHP of the app reads the php.ini of its release (php.js) instead of the one of the package.
 * PHP_INI_SCAN_DIR: php_ini is read after that; the colon in front keeps the folder of the package, with its extensions.
 * HOME: the user of an app has none, and /tmp (PrivateTmp=) is the folder that it can write to and no other app sees.
 * A value in shared/.env wins over these Environment= lines.
 * @param {import("./manifest.js").ServiceManifest} manifest
 * @param {{ current: string }} app
 * @param {import("./system.js").PlatformPaths} paths
 * @returns {string}
 */
function envLines(manifest, app, paths) {
  if (manifest.type === "python") {
    return "Environment=PYTHONPATH=vendor PYTHONUNBUFFERED=1 PYTHONDONTWRITEBYTECODE=1 MALLOC_ARENA_MAX=2\n";
  }
  if (manifest.type !== "php") return "";
  let out = `Environment=PHP_BINARY=${phpBinary(paths, manifest.php)} PHPRC=${app.current}/${paths.platformDir}\n`;
  if (manifest.root !== null) out += "Environment=HOME=/tmp\n";
  if (manifest.php_ini !== null) out += `Environment=PHP_INI_SCAN_DIR=:${app.current}/${manifest.php_ini}\n`;
  return out;
}

/**
 * Drop-in untuk template app@.service: perintah start, PORT, dan batas memori dari manifest. PORT tidak lewat
 * envLines karena worker tidak mendapatkannya. PORT di shared/.env tetap menang (EnvironmentFile= mengalahkan
 * Environment=).
 * PHP in "root" mode runs php-serve: /run/app-<name> holds the socket of PHP-FPM, for this app only, and when the app
 * stops only php-serve gets the signal, so that it can let running requests finish (KillMode=mixed).
 * @param {import("./manifest.js").ServiceManifest} manifest
 * @param {string[]} argv perintah lengkap dengan path absolut runtime (lib/runtime.js serviceArgv)
 * @param {{ current: string }} app
 * @param {import("./system.js").PlatformPaths} paths
 * @returns {string}
 */
export function renderSystemdDropIn(manifest, argv, app, paths) {
  const serve = manifest.type === "php" && manifest.root !== null ? `RuntimeDirectory=app-${manifest.name}\nRuntimeDirectoryMode=0700\nKillMode=mixed\n` : "";
  return `${HEADER(manifest.name)}[Service]\nExecStart=${argv.join(" ")}\n${serve}Environment=PORT=${manifest.port}\n${envLines(manifest, app, paths)}MemoryMax=${manifest.memory}\n`;
}

/**
 * Folder and process isolation for a worker drop-in (app@.service has the same rules, written with %i): the folder that
 * holds all apps is replaced by an empty one, only this app's folder is mounted back, and processes of other users are
 * hidden. ReadWritePaths= still opens shared/ inside it.
 * @param {{ dir: string }} app
 * @returns {string}
 */
export function isolationLines(app) {
  return `ProtectProc=invisible\nTemporaryFileSystem=${path.dirname(app.dir)}:ro\nBindReadOnlyPaths=${app.dir}\n`;
}

/**
 * Drop-in untuk template app-worker@.service: satu proses pendamping app.
 * @param {import("./manifest.js").ServiceManifest} manifest
 * @param {import("./manifest.js").Worker} worker
 * @param {string[]} argv
 * @param {import("./registry.js").AppPaths} app
 * @param {import("./system.js").PlatformPaths} paths
 * @returns {string}
 */
export function renderWorkerDropIn(manifest, worker, argv, app, paths) {
  return (
    `${HEADER(manifest.name)}[Service]\nUser=${app.user}\nGroup=${app.user}\n` +
    `WorkingDirectory=${app.current}\nEnvironmentFile=${app.env}\nReadWritePaths=${app.shared}\n${isolationLines(app)}` +
    `ExecStart=${argv.join(" ")}\n${envLines(manifest, app, paths)}MemoryMax=${worker.memory}\n`
  );
}
