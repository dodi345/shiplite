// @ts-check
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, describe, it } from "node:test";
import { parseManifest } from "../lib/manifest.js";
import { appPaths } from "../lib/registry.js";
import { readSharedSite, renderCaddySite, renderFrozenSite, renderSharedSite } from "../lib/render.js";
import { sharedSiteFile, syncSites } from "../lib/sites.js";
import { createTestEnv, fakeSystem, nodeManifest } from "./helpers.js";

const SHOP = "shop.example.com";
/** @param {Record<string, unknown>} [more] */
const web = (more) => nodeManifest("shop-web", { domains: [SHOP], port: 4301, ...more });
/** @param {Record<string, unknown>} [more] */
const api = (more) => nodeManifest("shop-api", { domains: [SHOP], port: 4302, paths: ["/api"], ...more });
/** @param {Record<string, unknown>} [more] */
const site = (more) => ({ name: "shop-web", type: "static", domains: [SHOP], package: ["dist"], root: "dist", ...more });

describe("renderSharedSite", () => {
  /** @param {...Record<string, unknown>} raw */
  const members = (...raw) => raw.map((value) => ({ manifest: parseManifest(value), currentDir: `/srv/apps/${value.name}/current` }));

  it("the part of an app goes to its port, everything else to the main app", () => {
    assert.equal(
      renderSharedSite(SHOP, members(api({ paths: ["/api", "/uploads"] }), web())),
      `# Shiplite: dibuat otomatis dari deploy.json aplikasi di bawah ini. Jangan diedit manual.
# domain: shop.example.com
# apps: shop-api shop-web
shop.example.com {
	encode zstd gzip
	header -Server
	@app-shop-api path /api /api/* /uploads /uploads/*
	handle @app-shop-api {
		reverse_proxy 127.0.0.1:4302 {
			header_up X-Real-IP {client_ip}
		}
	}
	handle {
		reverse_proxy 127.0.0.1:4301 {
			header_up X-Real-IP {client_ip}
		}
	}
}
`,
    );
  });

  it("without a main app the rest is 404", () => {
    assert.match(renderSharedSite(SHOP, members(api())), /\thandle \{\n\t\trespond 404\n\t\}\n\}\n$/);
  });

  it("a static main app keeps its rules, and its 404 page is outside the handles", () => {
    const text = renderSharedSite(SHOP, members(api(), site({ not_found: "404.html", redirects: [{ from: "/old", to: "/new", status: 301 }] })));
    assert.match(text, /^\t@redirect0 \{$/m);
    assert.match(text, /^\t\t\tredir @redirect0 \/new 301$/m);
    assert.match(text, /^\thandle_errors \{$/m);
    assert.ok(text.includes("root * /srv/apps/shop-web/current/dist"));
  });

  it("www. of a main app that redirects it is redirected as a whole", () => {
    const main = web({ domains: [SHOP, `www.${SHOP}`], redirect_www: true });
    const text = renderSharedSite(`www.${SHOP}`, members(api({ domains: [SHOP, `www.${SHOP}`] }), main));
    assert.match(text, /^www\.shop\.example\.com \{\n\tredir https:\/\/shop\.example\.com\{uri\} permanent\n\}\n$/m);
    assert.ok(!text.includes("reverse_proxy"));
  });

  it("its first lines say what it is about", () => {
    assert.deepEqual(readSharedSite(renderSharedSite(SHOP, members(api(), web()))), { domain: SHOP, apps: ["shop-api", "shop-web"] });
    assert.equal(readSharedSite(renderCaddySite(parseManifest(web()), "/x") ?? ""), null);
  });
});

describe("syncSites", () => {
  /** @type {ReturnType<typeof createTestEnv>} */
  let env;
  beforeEach(() => {
    env = createTestEnv();
  });
  afterEach(() => env.cleanup());

  /** Make this the active version of an app, as a deployment does before it writes the site. @param {Record<string, any>} raw */
  function activate(raw) {
    const app = appPaths(env.paths, raw.name);
    const release = path.join(app.releases, `r${fs.existsSync(app.releases) ? fs.readdirSync(app.releases).length : 0}`);
    fs.mkdirSync(release, { recursive: true });
    fs.writeFileSync(path.join(release, "deploy.json"), JSON.stringify(raw));
    if (!fs.existsSync(app.registration)) fs.writeFileSync(app.registration, JSON.stringify({ name: raw.name, space: "main" }));
    fs.rmSync(app.current, { force: true });
    fs.symlinkSync(release, app.current);
  }
  /** @param {Record<string, any>} raw @param {ReturnType<typeof fakeSystem>} [fake] */
  async function put(raw, fake = fakeSystem()) {
    activate(raw);
    await syncSites({ paths: env.paths, sys: fake.sys }, raw.name, "live");
    return fake;
  }
  const own = (/** @type {Record<string, any>} */ raw) => renderCaddySite(parseManifest(raw), appPaths(env.paths, raw.name).current);
  /** Every site, by file name. */
  const sites = () =>
    Object.fromEntries(fs.readdirSync(env.paths.caddySites).sort().map((file) => [file, fs.readFileSync(path.join(env.paths.caddySites, file), "utf8")]));
  const shared = path.basename(sharedSiteFile(platform(), SHOP));
  function platform() {
    return /** @type {any} */ ({ caddySites: "/" });
  }

  it("an app that shares nothing gets the same site as always, and Caddy is asked once", async () => {
    const fake = await put(web());
    assert.deepEqual(sites(), { "shop-web.caddy": own(web()) });
    assert.deepEqual(fake.calls.filter((call) => /caddy/.test(call)).map((call) => call.split(" ").slice(0, 2).join(" ")), ["caddy validate", "systemctl reload"]);
  });

  it("in either order: one file for the domain, and none of the apps has it too", async () => {
    for (const order of [[web(), api()], [api(), web()]]) {
      for (const raw of order) await put(raw);
      const now = sites();
      assert.deepEqual(Object.keys(now), [shared]);
      assert.match(now[shared] ?? "", /127\.0\.0\.1:4301[^]*/);
      assert.match(now[shared] ?? "", /@app-shop-api path \/api \/api\/\*/);
      for (const name of ["shop-web", "shop-api"]) await syncSites({ paths: env.paths, sys: fakeSystem().sys }, name, "removed");
      fs.rmSync(env.paths.caddySites, { recursive: true });
      for (const name of ["shop-web", "shop-api"]) fs.rmSync(appPaths(env.paths, name).dir, { recursive: true });
    }
  });

  it("the main app keeps a site for the domains that only it has", async () => {
    const main = web({ domains: [SHOP, "blog.example.com"] });
    await put(main);
    await put(api());
    assert.equal(sites()["shop-web.caddy"], own({ ...main, domains: ["blog.example.com"] }));
  });

  it("the other app is removed: the main app has its old site back, letter by letter", async () => {
    await put(web());
    const before = sites();
    await put(api());
    await syncSites({ paths: env.paths, sys: fakeSystem().sys }, "shop-api", "removed");
    assert.deepEqual(sites(), before);
  });

  it("the main app is removed: the part of the other one still answers", async () => {
    await put(web());
    await put(api());
    await syncSites({ paths: env.paths, sys: fakeSystem().sys }, "shop-web", "removed");
    assert.deepEqual(Object.keys(sites()), [shared]);
    assert.match(sites()[shared] ?? "", /@app-shop-api[^]*respond 404/);
  });

  it("a version that leaves the domain, or takes all of it, cleans up behind it", async () => {
    await put(web());
    await put(api());
    await put(api({ domains: ["api.example.com"], paths: undefined }));
    assert.deepEqual(Object.keys(sites()), ["shop-api.caddy", "shop-web.caddy"]);
    assert.equal(sites()["shop-web.caddy"], own(web()));
  });

  it("Caddy refuses: every file is as it was, also those of the other app", async () => {
    await put(web());
    const before = sites();
    await assert.rejects(put(api(), fakeSystem({ caddyValid: false })), /caddy validate/);
    assert.deepEqual(sites(), before);
    await put(api());
    const both = sites();
    await assert.rejects(put(web({ domains: ["new.example.com"] }), fakeSystem({ caddyValid: false })), /caddy validate/);
    assert.deepEqual(sites(), both);
  });

  it("a server that stops halfway never has a domain in two files, which Caddy would refuse from then on", async (t) => {
    const steps = [web(), api(), api({ domains: ["api.example.com"], paths: undefined }), api(), web({ domains: ["new.example.com"] }), web()];
    let changes = 0;
    const check = () => {
      changes += 1;
      const found = Object.values(sites()).flatMap((text) => [...text.matchAll(/^([a-z][^\n]*) \{$/gm)].flatMap(([, names = ""]) => names.split(", ")));
      assert.equal(new Set(found).size, found.length, `in two files after a change: ${found.join(" ")}`);
    };
    for (const method of /** @type {const} */ (["renameSync", "rmSync"])) {
      const real = /** @type {any} */ (fs[method]);
      t.mock.method(fs, method, (/** @type {any[]} */ ...args) => {
        real(...args);
        if (String(args.at(method === "renameSync" ? 1 : 0)).startsWith(env.paths.caddySites) && fs.existsSync(env.paths.caddySites)) check();
      });
    }
    for (const raw of steps) await put(raw);
    await assert.rejects(put(api({ domains: ["api.example.com"], paths: undefined }), fakeSystem({ caddyValid: false })), /caddy validate/);
    assert.ok(changes > 10);
  });

  it("two at the same time: both are in the result", async () => {
    activate(web());
    activate(api());
    const files = nodeManifest("shop-files", { domains: [SHOP], port: 4303, paths: ["/files"] });
    activate(files);
    await Promise.all(["shop-web", "shop-api", "shop-files"].map((name) => syncSites({ paths: env.paths, sys: { ...fakeSystem().sys, sleep: (ms) => new Promise((done) => setTimeout(done, ms / 100)) } }, name, "live")));
    assert.deepEqual(readSharedSite(sites()[shared] ?? "")?.apps, ["shop-api", "shop-files", "shop-web"]);
  });

  it("two apps for the whole domain, or overlapping parts, are refused and change nothing", async () => {
    await put(web());
    await put(api());
    const before = sites();
    await assert.rejects(put(nodeManifest("shop-two", { domains: [SHOP], port: 4304 })), /domain shop\.example\.com sudah dipakai aplikasi "shop-(?:two|web)"/);
    assert.deepEqual(sites(), before);
  });

  it("an unreadable deploy.json of the other app stops a deployment, but not a removal", async () => {
    await put(web());
    await put(api());
    const before = sites();
    fs.writeFileSync(path.join(appPaths(env.paths, "shop-api").current, "deploy.json"), "{");
    await assert.rejects(put(web({ port: 4309 })), /deploy\.json aplikasi "shop-api".*tidak terbaca/);
    assert.deepEqual(sites(), before);
    await syncSites({ paths: env.paths, sys: fakeSystem().sys }, "shop-web", "removed");
    assert.deepEqual(sites(), {});
  });

  it("its own unreadable deploy.json: the site given is kept", async () => {
    activate(web());
    fs.writeFileSync(path.join(appPaths(env.paths, "shop-web").current, "deploy.json"), "{");
    await syncSites({ paths: env.paths, sys: fakeSystem().sys }, "shop-web", "live", "# old\n");
    assert.deepEqual(sites(), { "shop-web.caddy": "# old\n" });
  });

  it("a frozen space: the shared domain has its page until an app is given back, and the other app's site waits for its own turn", async () => {
    const main = web({ domains: [SHOP, "blog.example.com"] });
    await put(main);
    await put(api());
    const live = sites();
    const set = (/** @type {string} */ name, /** @type {"live" | "frozen"} */ mode) => syncSites({ paths: env.paths, sys: fakeSystem().sys }, name, mode);
    await set("shop-web", "frozen");
    await set("shop-api", "frozen");
    assert.equal(sites()["shop-web.caddy"], renderFrozenSite(parseManifest({ ...main, domains: ["blog.example.com"] })));
    assert.match(sites()[shared] ?? "", /503/);
    assert.ok(!(sites()[shared] ?? "").includes("reverse_proxy"));
    await set("shop-api", "live");
    assert.equal(sites()[shared], live[shared]);
    assert.match(sites()["shop-web.caddy"] ?? "", /503/);
    await set("shop-web", "live");
    assert.deepEqual(sites(), live);
  });

  it("removing one app of a frozen space leaves the other one frozen", async () => {
    await put(web());
    await put(api());
    for (const name of ["shop-web", "shop-api"]) await syncSites({ paths: env.paths, sys: fakeSystem().sys }, name, "frozen");
    await syncSites({ paths: env.paths, sys: fakeSystem().sys }, "shop-api", "removed");
    assert.deepEqual(sites(), { "shop-web.caddy": renderFrozenSite(parseManifest(web())) });
  });

  it("www. of the main app is redirected while the domain itself is shared", async () => {
    await put(web({ domains: [SHOP, `www.${SHOP}`], redirect_www: true }));
    await put(api());
    assert.match(sites()["shop-web.caddy"] ?? "", /^# Shiplite[^\n]*\nwww\.shop\.example\.com \{\n\tredir https:\/\/shop\.example\.com\{uri\} permanent\n\}\n$/);
  });
});
