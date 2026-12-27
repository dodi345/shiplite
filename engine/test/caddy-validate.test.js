// @ts-check
// Validasi config hasil render dengan Caddy sungguhan (image Docker resmi). Dilewati kalau
// Docker tidak ada. Menjaga sintaks Caddyfile, bukan hanya string-nya.
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { parseManifest } from "../lib/manifest.js";
import { renderPanelGlobal, renderPanelSite } from "../lib/panel.js";
import { renderCaddySite, renderFrozenShared, renderFrozenSite, renderSharedSite } from "../lib/render.js";
import { realRun } from "../lib/system.js";
import { nodeManifest } from "./helpers.js";

const CADDY_IMAGE = "caddy:2";
const BASE_CADDYFILE = fileURLToPath(new URL("../caddy/Caddyfile", import.meta.url));
const hasDocker = realRun("docker", ["info", "--format", "{{.ServerVersion}}"]).status === 0;

/**
 * @param {Record<string, string>} sites nama file → isi
 * @param {Record<string, string> | null} [globals] isi global.d/ (null = folder tidak ada)
 */
function validate(sites, globals = null) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "caddy-validate-"));
  try {
    fs.copyFileSync(BASE_CADDYFILE, path.join(dir, "Caddyfile"));
    fs.mkdirSync(path.join(dir, "sites"));
    for (const [file, content] of Object.entries(sites)) fs.writeFileSync(path.join(dir, "sites", file), content);
    if (globals !== null) {
      fs.mkdirSync(path.join(dir, "global.d"));
      for (const [file, content] of Object.entries(globals)) fs.writeFileSync(path.join(dir, "global.d", file), content);
    }
    fs.chmodSync(dir, 0o755);
    return realRun("docker", [
      "run",
      "--rm",
      "--network",
      "none",
      "-v",
      `${dir}:/etc/caddy:ro`,
      CADDY_IMAGE,
      "caddy",
      "validate",
      "--config",
      "/etc/caddy/Caddyfile",
      "--adapter",
      "caddyfile",
    ]);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

describe("Caddyfile valid menurut Caddy", { skip: hasDocker ? false : "Docker tidak tersedia" }, () => {
  it("config utama tanpa situs (server baru)", () => {
    const result = validate({});
    assert.equal(result.status, 0, result.stderr);
  });

  it("situs node + statis (SPA, 404, redirect www) sekaligus", () => {
    const api = parseManifest(nodeManifest("words", { domains: ["words.example.com"] }));
    const site = parseManifest({
      name: "situs",
      type: "static",
      domains: ["contoh.com", "www.contoh.com"],
      redirect_www: true,
      package: ["dist"],
      root: "dist",
      spa: true,
      not_found: "404.html",
    });
    const result = validate({
      "words.caddy": renderCaddySite(api, "/srv/apps/words/current"),
      "situs.caddy": renderCaddySite(site, "/srv/apps/situs/current"),
    });
    assert.equal(result.status, 0, result.stderr);
  });

  it("a domain of several apps: main app with a process, static, frozen, and none", () => {
    const app = (/** @type {string} */ name, /** @type {Record<string, unknown>} */ more) => ({ manifest: parseManifest(more.type ? { name, ...more } : nodeManifest(name, more)), currentDir: `/srv/apps/${name}/current` });
    const parts = (/** @type {string} */ domain) => [app("api", { domains: [domain], paths: ["/api", "/uploads"] }), app("files", { domains: [domain], paths: ["/files"], port: 4303 })];
    const site = { type: "static", domains: ["b.example.com"], package: ["dist"], root: "dist", clean_urls: true, immutable: ["/_astro/*"], headers: { "X-Frame-Options": "DENY" }, redirects: [{ from: "/old", to: "/new", status: 301 }], not_found: { "/id/": "id/404.html", "/": "404.html" } };
    const result = validate({
      "_shared-a.caddy": renderSharedSite("a.example.com", [...parts("a.example.com"), app("web", { domains: ["a.example.com"] })]),
      "_shared-b.caddy": renderSharedSite("b.example.com", [...parts("b.example.com"), app("site", site)]),
      "_shared-c.caddy": renderSharedSite("c.example.com", parts("c.example.com")),
      "_shared-d.caddy": renderFrozenShared("d.example.com", parts("d.example.com").map(({ manifest }) => manifest)),
      "web.caddy": renderCaddySite({ ...parseManifest(nodeManifest("web", { domains: ["www.a.example.com", "a.example.com"], redirect_www: true })), domains: ["www.a.example.com"] }, "/x"),
    });
    assert.equal(result.status, 0, result.stderr);
  });

  it("the page of a frozen space", () => {
    const m = parseManifest(nodeManifest("words", { domains: ["words.example.com", "www.words.example.com"], redirect_www: true }));
    const result = validate({ "words.caddy": String(renderFrozenSite(m)) });
    assert.equal(result.status, 0, result.stderr);
  });

  // install.sh looks for these words in Caddy's answer to name the owner's file.
  it("an owner's own default log is refused with the words the installer knows; a log with a name is accepted", () => {
    const refused = validate({}, { "50-mine.caddy": "log {\n\toutput stderr\n}\n" });
    assert.notEqual(refused.status, 0);
    assert.match(refused.stderr, /duplicate global log option for: default/);
    const named = validate({}, { "50-mine.caddy": "log mine {\n\toutput stderr\n}\n" });
    assert.equal(named.status, 0, named.stderr);
  });

  it("Caddyfile dengan global.d kosong valid", () => {
    const result = validate({}, {});
    assert.equal(result.status, 0, result.stderr);
    // Isi global.d benar-benar dibaca di blok global: opsi yang tidak dikenal ditolak.
    const broken = validate({}, { "rusak.caddy": "opsi_tidak_dikenal on\n" });
    assert.notEqual(broken.status, 0);
    assert.match(broken.stderr, /opsi_tidak_dikenal/);
  });

  it("situs panel domain + IP shortlived + default_sni valid", () => {
    /** @type {import("../lib/panel.js").PanelState} */
    const state = { ip: "203.0.113.10", ipOpen: true, domain: "panel.example.com", access: null, tunnel: false, ipTls: "acme" };
    const words = parseManifest(nodeManifest("words", { domains: ["words.example.com"] }));
    for (const ipTls of /** @type {const} */ (["acme", "internal"])) {
      const site = renderPanelSite({ ...state, ipTls });
      const global = renderPanelGlobal({ ...state, ipTls });
      assert.ok(site !== null && global !== null);
      const result = validate(
        { "_panel.caddy": site, "words.caddy": renderCaddySite(words, "/srv/apps/words/current") ?? "" },
        { "panel.caddy": global },
      );
      assert.equal(result.status, 0, `${ipTls}: ${result.stderr}`);
    }
  });

  it("situs loopback tunnel valid: hanya tunnel, dan bersama domain + IP", () => {
    /** @type {import("../lib/panel.js").PanelState} */
    const all = { ip: "203.0.113.10", ipOpen: true, domain: "panel.example.com", access: null, tunnel: true, ipTls: "acme" };
    for (const state of [{ ...all, ipOpen: false, domain: null }, all]) {
      const site = renderPanelSite(state);
      const global = renderPanelGlobal(state);
      assert.ok(site !== null && site.includes("http://:461 {"), String(site));
      const result = validate({ "_panel.caddy": site }, global === null ? {} : { "panel.caddy": global });
      assert.equal(result.status, 0, result.stderr);
    }
  });

  it("config rusak memang ditolak (validasi bekerja)", () => {
    const result = validate({ "rusak.caddy": "contoh.com {\n\treverse_proxy\n" });
    assert.notEqual(result.status, 0);
  });
});
