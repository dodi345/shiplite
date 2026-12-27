// @ts-check
// Repositories with several apps: which folders are apps, and what is proposed for each (lib/detect-apps.js).
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { filesToRead } from "../lib/detect.js";
import { appFolders, foundApps, inTree, servedFolder } from "../lib/detect-apps.js";
import { NAME_RE, parseManifest } from "../lib/manifest.js";
import { json, NODE_SERVER, PHP_CATALOG, UP } from "./detect-helpers.js";

/** @typedef {import("../lib/detect-apps.js").FoundApp} FoundApp */
/** @typedef {Record<string, string | number>} Files */

/** Reads like the engine does: only what filesToRead asks for. @param {{ path: string, size: number }[]} tree @param {(path: string) => string | number | undefined} content */
function read(tree, content) {
  /** @type {Record<string, string>} */
  const files = {};
  for (let round = 0; round < 2; round++) {
    for (const path of filesToRead(tree, round === 0 ? undefined : files)) {
      const text = content(path);
      if (typeof text === "string") files[path] = text;
    }
  }
  return { tree, files, catalog: PHP_CATALOG, now: new Date("2026-12-23T12:00:00Z") };
}

/** @param {Files} repo */
const treeOf = (repo) => Object.entries(repo).map(([path, v]) => ({ path, size: typeof v === "number" ? v : Buffer.byteLength(v) }));

/** @param {Files} repo @param {string} [name] @param {{ path: string, size: number }[]} [tree] */
function look(repo, name = "toko", tree = treeOf(repo)) {
  const { folders, more, unusable } = appFolders(tree);
  const inputs = folders.map((folder) => ({ folder, input: read(inTree(tree, folder), (path) => repo[`${folder}/${path}`]) }));
  const apps = foundApps({ root: read(tree, (path) => repo[path]), folders: inputs, repo: name });
  return { apps, more, unusable, servedBy: servedFolder(apps) };
}

/** Puts files in a folder. @param {string} folder @param {Files} files @returns {Files} */
const inside = (folder, files) => Object.fromEntries(Object.entries(files).map(([path, content]) => [`${folder}/${path}`, content]));
/** @param {FoundApp[]} apps @param {string} directory @returns {FoundApp} */
function app(apps, directory) {
  const found = apps.find((one) => one.directory === directory);
  assert.ok(found, `no app in "${directory}": ${apps.map((one) => one.directory).join(", ")}`);
  return found;
}
/** @param {FoundApp} found */
const codes = (found) => found.warnings.map(({ code }) => code);

/** Every app that runs passes the check of a deployment, with the suggested name and paths. @param {FoundApp[]} apps */
function assertValid(apps) {
  for (const { name, role, paths, manifest } of apps.filter((one) => one.role !== "library")) {
    const service = manifest.type !== "static";
    const raw = JSON.parse(JSON.stringify(manifest).replaceAll("{port}", "4900"));
    parseManifest({ ...raw, name, domains: ["toko.example.com"], ...(service ? { port: 4900 } : {}), ...(role === "backend" && paths.length > 0 ? { paths } : {}) });
  }
}

const NEXT = { "package.json": json({ name: "web", scripts: { build: "next build", start: "next start" }, dependencies: { next: "16", react: "19" } }), "src/app/page.tsx": 1, "public/logo.svg": 1 };
const LOCK = { "package-lock.json": 1 };
const REWRITES = `const api = process.env.API_URL ?? "http://127.0.0.1:8000";
export default {
  async redirects() {
    return [{ source: "/old/:id", destination: "/new/:id", permanent: true }];
  },
  async rewrites() {
    return [
      // { source: "/commented/:path*", destination: \`\${api}/commented/:path*\` },
      { source: "/api/:path*", destination: \`\${api}/api/:path*\` },
      { source: "/storage/:path*", destination: \`\${api}/storage/:path*\` },
      { source: "/stats/:path*", destination: "https://stats.example.com/:path*" },
      { source: "/start", destination: "/welcome" },
    ];
  },
  async headers() {
    return [{ source: "/secret/:path*", headers: [] }];
  },
};
`;
const LARAVEL = { "composer.json": json({ require: { php: "^8.3", "laravel/framework": "^13.0", "laravel/sanctum": "^4" } }), "composer.lock": 1, artisan: 1, "bootstrap/app.php": UP, "public/index.php": 1 };
const VITE = { "package.json": json({ name: "web", scripts: { build: "vite build" }, dependencies: { react: "19" }, devDependencies: { vite: "8" } }), "index.html": 1, "src/main.tsx": 1 };
const FASTAPI = { "requirements.txt": "fastapi\nuvicorn\n", "main.py": 'app = FastAPI()\n@app.get("/health")\n' };
const EXPRESS = { "package.json": json({ name: "api", scripts: { start: "node server.js" }, dependencies: { express: "5" } }), "server.js": NODE_SERVER };

describe("the four patterns", () => {
  it("Next.js and PHP with Composer: /api and /uploads for the backend, each built in its own folder", () => {
    const { apps, more, servedBy } = look({
      "README.md": 1,
      ...inside("apps/web", { ...NEXT, ...LOCK }),
      ...inside("apps/api", { "composer.json": json({ require: { "slim/slim": "^4" } }), "public/index.php": 1, "public/uploads/.gitkeep": 0 }),
    });
    assert.deepEqual(apps.map(({ directory, name, role, framework, language, paths }) => [directory, name, role, framework ?? language, paths]), [
      ["apps/api", "toko-api", "backend", "php", ["/api", "/uploads"]],
      ["apps/web", "toko-web", "frontend", "next", []],
    ]);
    assert.deepEqual([more, servedBy], [[], null]);
    for (const { manifest, directory, watch } of apps) assert.deepEqual([manifest.directory, watch], [directory, []]);
    assert.equal(app(apps, "apps/web").manifest.build, "npm ci && npm run build && npm prune --omit=dev && rm -rf .next/cache");
    assert.deepEqual(app(apps, "apps/api").manifest.shared, ["public/uploads"]);
    assertValid(apps);
  });

  it("Next.js that passes addresses on to Laravel: only what goes to the backend, not redirects, headers or other services", () => {
    const { apps } = look({ ...inside("web", { ...NEXT, ...LOCK, "next.config.ts": REWRITES }), ...inside("api", LARAVEL) });
    const api = app(apps, "api");
    assert.deepEqual([api.framework, api.manifest.directory, api.manifest.root], ["laravel", "api", "public"]);
    assert.deepEqual(api.paths, ["/api", "/storage", "/sanctum"]);
    assertValid(apps);
  });

  it("Laravel: /storage and /broadcasting only when something uses them", () => {
    const paths = (/** @type {Files} */ files) => app(look({ ...inside("web", { ...NEXT, ...LOCK }), ...inside("api", { ...LARAVEL, ...files }) }).apps, "api").paths;
    assert.deepEqual(paths({}), ["/api", "/sanctum"]);
    assert.deepEqual(paths({ ".env.example": "FILESYSTEM_DISK=public\n" }), ["/api", "/storage", "/sanctum"]);
    assert.deepEqual(paths({ ".env.example": "FILESYSTEM_DISK=local\n", "composer.json": json({ require: { "laravel/framework": "^13.0", "laravel/reverb": "^1" } }) }), ["/api", "/broadcasting"]);
  });

  it("FastAPI in the root and Vite in web: two apps, and the question whether the root serves web", () => {
    const { apps, servedBy } = look({ ...FASTAPI, "app/x.py": 1, ...inside("web", { ...VITE, ...LOCK }) });
    assert.deepEqual(apps.map(({ directory, name, role }) => [directory, name, role]), [["", "toko", "backend"], ["web", "toko-web", "frontend"]]);
    assert.equal(servedBy, "web");
    const root = app(apps, "");
    assert.equal("directory" in root.manifest, false);
    assert.deepEqual(root.manifest.package, ["vendor", "app", "main.py"], "the folder of the other app is not part of this one");
    assert.deepEqual([root.paths, root.watch], [["/api"], []]);
    assert.deepEqual([app(apps, "web").manifest.root, app(apps, "web").manifest.directory], ["dist", "web"]);
    assertValid(apps);
  });

  it("two Node apps in a workspace: built and packaged in the root", () => {
    const { apps } = look({
      "package.json": json({ private: true, workspaces: ["apps/*", "packages/*"] }), ...LOCK, "turbo.json": 1,
      ...inside("apps/web", NEXT), ...inside("apps/api", EXPRESS), "packages/ui/package.json": json({ name: "ui" }), "packages/ui/index.js": 1,
    });
    assert.deepEqual(apps.map(({ directory, role }) => [directory, role]), [["apps/api", "backend"], ["apps/web", "frontend"], ["packages/ui", "library"]]);
    assertValid(apps);
  });
});

describe("workspaces", () => {
  const SHARED = { "packages/ui/package.json": json({ name: "@toko/ui" }), "packages/ui/index.js": 1 };
  const web = (/** @type {Files} */ more = {}) => inside("apps/web", { ...NEXT, ...more });
  const npm = { "package.json": json({ private: true, workspaces: ["apps/*", "packages/*"] }), ...LOCK, "turbo.json": 1 };
  const pnpm = { "package.json": json({ private: true }), "pnpm-lock.yaml": 1, "pnpm-workspace.yaml": 'packages:\n  - "apps/*"\n  # a comment\n  - packages/*\n' };
  const PACKAGE = (/** @type {string} */ folder) => ["package.json", "node_modules", "packages", folder];

  it("npm: Next.js and Express", () => {
    const { apps } = look({ ...npm, ...SHARED, ...web(), ...inside("apps/api", EXPRESS) });
    const [next, api] = [app(apps, "apps/web"), app(apps, "apps/api")];
    assert.equal(next.manifest.build, "npm ci && npm run build --workspace apps/web && npm prune --omit=dev && rm -rf apps/web/.next/cache");
    assert.deepEqual(next.manifest.start, ["node", "node_modules/next/dist/bin/next", "start", "apps/web", "-H", "127.0.0.1", "-p", "{port}"]);
    assert.deepEqual(next.manifest.package, PACKAGE("apps/web"));
    assert.equal(api.manifest.build, "npm ci && npm prune --omit=dev");
    assert.deepEqual(api.manifest.start, ["node", "apps/api/server.js"]);
    assert.deepEqual(api.manifest.package, PACKAGE("apps/api"));
    for (const one of [next, api]) {
      assert.equal("directory" in one.manifest, false);
      assert.deepEqual(one.watch, ["packages", "package.json", "package-lock.json", "turbo.json"]);
      assert.equal(codes(one).includes("lockfile-missing"), false);
    }
    assert.deepEqual([codes(next).includes("workspace-folder"), codes(api).includes("workspace-folder")], [false, true]);
    assertValid(apps);
  });

  it("pnpm: the packages of an app are in its own folder, and nothing is pruned", () => {
    const { apps } = look({ ...pnpm, ...SHARED, ...web(), ...inside("apps/api", EXPRESS) });
    const next = app(apps, "apps/web");
    assert.equal(next.manifest.build, "pnpm install --frozen-lockfile && pnpm --filter ./apps/web build && rm -rf apps/web/.next/cache");
    assert.deepEqual(next.manifest.start, ["node", "apps/web/node_modules/next/dist/bin/next", "start", "apps/web", "-H", "127.0.0.1", "-p", "{port}"]);
    assert.deepEqual(next.watch, ["packages", "package.json", "pnpm-lock.yaml", "pnpm-workspace.yaml"]);
    assert.equal(app(apps, "apps/api").manifest.build, "pnpm install --frozen-lockfile");
    assertValid(apps);
  });

  it("Yarn and Bun: the build runs inside the folder, the rest in the root", () => {
    const build = (/** @type {Files} */ files, manager = "") => app(look({ ...SHARED, ...web(), "package.json": json({ workspaces: { packages: ["./apps/*/", "packages/*"] }, ...(manager ? { packageManager: manager } : {}) }), ...files }).apps, "apps/web").manifest.build;
    assert.equal(build({ "yarn.lock": 1 }), "yarn install --frozen-lockfile && (cd apps/web && yarn run build) && yarn install --frozen-lockfile --production --ignore-scripts && rm -rf apps/web/.next/cache");
    assert.match(build({ "yarn.lock": 1 }, "yarn@4.9.0"), /&& yarn workspaces focus --all --production &&/);
    assert.equal(build({ "bun.lock": 1 }), "bun install --frozen-lockfile --linker hoisted && (cd apps/web && bun run build) && rm -rf apps/web/.next/cache");
  });

  it("Next.js standalone: files are copied to where the server is, and only its own output is sent", () => {
    for (const root of [npm, pnpm]) {
      const { apps } = look({ ...root, ...SHARED, ...web({ "next.config.js": 'module.exports = {\n  output: "standalone",\n  outputFileTracingRoot: path.join(__dirname, "../.."),\n};\n' }) });
      const next = app(apps, "apps/web");
      const dir = "apps/web/.next/standalone";
      assert.ok(next.manifest.build.endsWith(` && cp -r apps/web/public ${dir}/apps/web/ && cp -r apps/web/.next/static ${dir}/apps/web/.next/ && echo HOSTNAME=127.0.0.1 > ${dir}/listen.env`), next.manifest.build);
      assert.deepEqual(next.manifest.package, [dir]);
      assert.deepEqual(next.manifest.start, ["node", `--env-file=${dir}/listen.env`, `${dir}/apps/web/server.js`]);
      assert.equal(codes(next).includes("next-tracing-root"), false);
      assertValid(apps);
    }
  });

  it("Next.js standalone whose output can land elsewhere: a warning", () => {
    const config = { "next.config.js": 'module.exports = { output: "standalone" };\n' };
    assert.ok(codes(app(look({ ...npm, ...SHARED, ...web(config) }).apps, "apps/web")).includes("next-tracing-root"));
    // On its own, but Next.js takes the folder with the outer lock file for the root.
    const alone = { ...LOCK, "package.json": json({ private: true }), ...web({ ...config, ...LOCK }) };
    assert.ok(codes(app(look(alone).apps, "apps/web")).includes("next-tracing-root"));
    assert.equal(codes(app(look({ ...web({ ...config, ...LOCK }) }).apps, "apps/web")).includes("next-tracing-root"), false);
  });

  it("static sites and other servers: the output is found below the folder", () => {
    const { apps } = look({
      ...npm, ...inside("apps/admin", VITE),
      ...inside("apps/shop", { "package.json": json({ scripts: { build: "nuxt build" }, dependencies: { nuxt: "4" } }) }),
      ...inside("apps/blog", { "package.json": json({ dependencies: { astro: "7", "@astrojs/node": "10" } }) }),
    });
    const [admin, shop, blog] = ["apps/admin", "apps/shop", "apps/blog"].map((folder) => app(apps, folder).manifest);
    assert.deepEqual([admin?.build, admin?.package, admin?.root], ["npm ci && npm run build --workspace apps/admin", ["apps/admin/dist"], "apps/admin/dist"]);
    assert.deepEqual([shop?.package, shop?.start], [["apps/shop/.output"], ["node", "--env-file=apps/shop/.output/listen.env", "apps/shop/.output/server/index.mjs"]]);
    assert.ok(blog?.build.startsWith("npm ci && npm exec --workspace apps/blog -- astro build && "), blog?.build);
    assertValid(apps);
  });

  it("Laravel in a workspace keeps its folder, with the package manager of the root", () => {
    const frontend = { ...LARAVEL, "package.json": json({ scripts: { build: "vite build" }, devDependencies: { vite: "8" } }) };
    const { apps } = look({ ...pnpm, ...SHARED, ...web(), ...inside("apps/api", frontend) });
    const { manifest, watch } = app(apps, "apps/api");
    assert.equal(manifest.directory, "apps/api");
    assert.match(manifest.build, /^composer install .* && pnpm install --frozen-lockfile && pnpm run build$/);
    assert.deepEqual([manifest.root, manifest.shared], ["public", ["storage"]]);
    assert.ok(watch.includes("pnpm-lock.yaml"));
    const plain = app(look({ ...pnpm, ...web(), ...inside("apps/api", LARAVEL) }).apps, "apps/api");
    assert.deepEqual([plain.manifest.directory, plain.watch], ["apps/api", []]);
    assertValid(apps);
  });

  it("shared packages with a build of their own come first, in the order they need", () => {
    const pkg = (/** @type {string} */ name, /** @type {string[]} */ ...uses) => json({ name, scripts: { build: "tsc" }, dependencies: Object.fromEntries(uses.map((use) => [use, "*"])) });
    const { apps } = look({
      ...npm, "packages/a/package.json": pkg("a", "b"), "packages/b/package.json": pkg("b", "a"), "packages/c/package.json": pkg("c"),
      ...inside("apps/api", { ...EXPRESS, "package.json": json({ name: "api", scripts: { start: "node server.js" }, dependencies: { express: "5", a: "*" } }) }),
    });
    assert.equal(app(apps, "apps/api").manifest.build, "npm ci && npm run build --workspace packages/b && npm run build --workspace packages/a && npm prune --omit=dev");
  });

  it("a shared package next to the apps is sent and watched by the app that uses it only", () => {
    const { apps } = look({
      ...npm, "apps/shared/package.json": json({ name: "shared" }), ...inside("apps/api", EXPRESS),
      ...inside("apps/web", { ...NEXT, "package.json": json({ scripts: { build: "next build" }, dependencies: { next: "16", shared: "*" } }) }),
    });
    assert.deepEqual(app(apps, "apps/web").manifest.package, ["package.json", "node_modules", "apps/shared", "apps/web"]);
    assert.deepEqual(app(apps, "apps/api").manifest.package, ["package.json", "node_modules", "apps/api"]);
    assert.equal(app(apps, "apps/shared").role, "library");
  });

  it("a folder outside the workspace, or with its own lock file, stands alone", () => {
    const { apps } = look({
      "package.json": json({ workspaces: ["apps/*", "!apps/old"] }), ...LOCK,
      ...inside("apps/web", NEXT), ...inside("apps/old", EXPRESS), ...inside("apps/own", { ...EXPRESS, ...LOCK }), ...inside("tool", EXPRESS),
    });
    assert.deepEqual(apps.map(({ directory, manifest }) => [directory, manifest.directory]), [["tool", "tool"], ["apps/old", "apps/old"], ["apps/own", "apps/own"], ["apps/web", undefined]]);
    // Settings only: not a workspace.
    const settings = look({ "package.json": json({}), "pnpm-lock.yaml": 1, "pnpm-workspace.yaml": "onlyBuiltDependencies:\n  - esbuild\n", ...web(), ...inside("apps/api", EXPRESS) });
    assert.equal(app(settings.apps, "apps/api").manifest.directory, "apps/api");
  });

  it("folders that the app writes to are named from the root; one that is too deep is pointed out", () => {
    const { apps } = look({ ...npm, ...inside("apps/api", { ...EXPRESS, "uploads/.gitkeep": 0, "public/uploads/.gitkeep": 0 }) });
    const api = app(apps, "apps/api");
    assert.deepEqual([api.manifest.shared, api.manifest.backup], [["apps/api/uploads"], ["apps/api/uploads"]]);
    assert.match(api.warnings.find(({ code }) => code === "workspace-shared")?.text ?? "", /apps\/api\/public\/uploads/);
    assertValid(apps);
  });
});

describe("which folders are apps", () => {
  it("a plain repository: no list, also with packages, examples and tools in it", () => {
    for (const repo of [
      { ...NEXT, ...LOCK },
      FASTAPI,
      { ...EXPRESS, ...LOCK, "examples/a/package.json": 1, "tests/app/package.json": 1, "node_modules/x/package.json": 1, "functions/package.json": json({ main: "index.js" }), "functions/index.js": 1 },
      { ...LARAVEL, "packages/tool/composer.json": json({}), "packages/tool/src/A.php": 1 },
      { "Cargo.toml": "[workspace]\n", "Cargo.lock": 1, "crates/web/Cargo.toml": '[package]\nname = "web"\n', "crates/web/src/main.rs": 1 },
      { "index.html": 1 },
      {},
    ]) assert.deepEqual(look(repo), { apps: [], more: [], unusable: [], servedBy: null });
  });

  it("closest to the root first, then by name; at most six, and the others are named", () => {
    const tree = ["b/c/go.mod", "z/go.mod", "a/go.mod", "b/a/go.mod", "b/b/go.mod", "b/d/go.mod", "b/e/go.mod", "a/b/c/go.mod", "docs/go.mod", ".hidden/go.mod", "x/.tool/go.mod", "go.mod", "a/composer.json"].map((path) => ({ path, size: 1 }));
    assert.deepEqual(appFolders(tree), { folders: ["a", "z", "b/a", "b/b", "b/c", "b/d"], more: ["b/e"], unusable: [] });
    const { apps, more } = look(Object.assign({}, ...Array.from({ length: 9 }, (_, i) => inside(`apps/s${i}`, EXPRESS))));
    assert.deepEqual([apps.length, more], [6, ["apps/s6", "apps/s7", "apps/s8"]]);
  });

  it("the files in a folder count, not its name; also three deep, and without a package file", () => {
    const plain = { "index.php": "<?php\nrequire 'db.php';\n", "db.php": "<?php\n", "admin/index.php": "<?php\n" };
    const django = { "manage.py": "os.environ.setdefault('DJANGO_SETTINGS_MODULE', 'inti.settings')\n", "inti/wsgi.py": "application = 1\n", "inti/settings.py": 1, "inti/templates/index.html": 1 };
    for (const [front, back, files, language] of /** @type {[string, string, Files, string][]} */ ([
      ["tampilan", "mesin", LARAVEL, "php"],
      ["Situs_v2", "core.service", EXPRESS, "node"],
      ["src/klien/situs", "src/server/inti", LARAVEL, "php"],
      ["halaman", "proses", plain, "php"],
      ["halaman", "proses", { "public/index.php": "<?php\n", "src/a.php": "<?php\n" }, "php"],
      ["muka", "otak", django, "python"],
    ])) {
      const { apps, more } = look({ "README.md": 1, "docker-compose.yml": 1, ...inside(front, { ...NEXT, ...LOCK }), ...inside(back, files) });
      assert.deepEqual(apps.map(({ directory, role }) => [directory, role]).sort(), [[front, "frontend"], [back, "backend"]].sort());
      assert.deepEqual([app(apps, back).language, more], [language, []], back);
      assertValid(apps);
    }
    const site = look({ ...inside("halaman", { "index.html": 1, "style.css": 1 }), ...inside("mesin", EXPRESS) });
    assert.deepEqual([app(site.apps, "halaman").role, app(site.apps, "halaman").manifest.type], ["frontend", "static"]);
  });

  it("pages and scripts of an app are not apps", () => {
    const pages = { ...inside("emails", { "index.html": 1 }), ...inside("bagian/kasir", { "index.html": 1 }) };
    for (const root of [LARAVEL, FASTAPI, EXPRESS, { "index.php": 1 }, { "index.html": 1 }]) assert.deepEqual(look({ ...root, ...pages }).apps, []);
    assert.deepEqual(look({ ...LARAVEL, "admin/index.php": 1 }).apps, []);
    // The root only holds the tools for both.
    const { apps } = look({ "package.json": json({ scripts: { dev: "concurrently a b" } }), ...inside("tampilan", { ...VITE, ...LOCK }), ...inside("mesin", { "index.php": "<?php\n" }) });
    assert.deepEqual(apps.map(({ directory }) => directory), ["mesin", "tampilan"]);
  });

  it("a folder in a language without support is named, after the others", () => {
    for (const file of ["pom.xml", "build.gradle.kts", "Gemfile", "mix.exs", "Toko.csproj"]) {
      const { apps } = look({ ...inside("a", { [file]: 1 }), ...inside("web", { ...NEXT, ...LOCK }) });
      assert.deepEqual(apps.map(({ directory, role, language }) => [directory, role, language]), [["web", "frontend", "node"], ["a", "library", "other"]], file);
      assert.deepEqual(codes(app(apps, "a")), ["language-unsupported"], file);
    }
    assert.deepEqual(look({ ...inside("mobile", { "package.json": json({ dependencies: { expo: "55" } }), "android/build.gradle": 1 }), ...inside("api", EXPRESS) }).apps.map(({ directory }) => directory), ["api", "mobile"]);
  });

  it("a folder that starts with the name of the repository does not repeat it", () => {
    const names = look({ ...inside("Toko-BE", EXPRESS), ...inside("toko-fe", { ...VITE, ...LOCK }), ...inside("tokoku", EXPRESS), ...inside("toko-", EXPRESS) }).apps.map(({ directory, name }) => [directory, name]);
    assert.deepEqual(names, [["Toko-BE", "toko-be"], ["toko-", "toko-app"], ["toko-fe", "toko-fe"], ["tokoku", "toko-tokoku"]]);
  });

  it("files of a folder, without its name in front", () => {
    const tree = [{ path: "apps/web/a/b", size: 3 }, { path: "apps/webx/a", size: 1 }, { path: "apps/web", size: 1 }];
    assert.deepEqual(inTree(tree, "apps/web"), [{ path: "a/b", size: 3 }]);
    assert.equal(inTree(tree, ""), tree);
  });

  it("something that neither runs nor is served is a library", () => {
    const role = (/** @type {Files} */ files) => app(look({ ...inside("web", { ...NEXT, ...LOCK }), ...inside("other", files) }).apps, "other").role;
    assert.equal(role({ "package.json": json({ name: "ui", main: "index.js" }), "index.js": 1 }), "library");
    assert.equal(role({ "package.json": json({ scripts: { start: "expo start" }, dependencies: { expo: "55" } }) }), "library");
    assert.equal(role({ "composer.json": json({}), "src/A.php": 1 }), "library");
    assert.equal(role({ "go.mod": "module a\n", "pkg/lib.go": 1 }), "library");
    assert.equal(role({ "requirements.txt": "requests\n" }), "library");
    assert.equal(role({ "package.json": json({ scripts: { start: "react-router-serve build/server/index.js" } }) }), "backend");
    assert.equal(role(EXPRESS), "backend");
    assert.equal(role(FASTAPI), "backend");
    assert.equal(role(VITE), "frontend");
    const used = look({ ...inside("api", { ...EXPRESS, "package.json": json({ scripts: { start: "node server.js" }, dependencies: { express: "5", log: "*" } }) }), ...inside("log", { "package.json": json({ name: "log", dependencies: { express: "5" } }), "index.js": 1 }) });
    assert.equal(app(used.apps, "log").role, "library");
  });

  it("a root that only starts, documents or holds the folders is not an app", () => {
    const folders = { ...inside("backend", EXPRESS), ...inside("frontend", { ...VITE, ...LOCK }) };
    for (const root of [
      { "package.json": json({ scripts: { start: 'concurrently "npm --prefix backend start"', dev: "x" }, devDependencies: { concurrently: "9" } }) },
      { "package.json": json({ private: true, workspaces: ["backend"], scripts: { start: "turbo start", build: "turbo build" }, dependencies: { next: "16" } }) },
      { "docs/index.html": 1 },
      { "requirements.txt": "ruff\n" },
    ]) assert.deepEqual(look({ ...root, ...folders }).apps.map(({ directory }) => directory), ["backend", "frontend"], JSON.stringify(root));
    const web = look({ ...inside("web", { "composer.json": json({}), "index.php": 1 }), ...inside("api", EXPRESS) });
    assert.deepEqual(web.apps.map(({ directory }) => directory), ["api", "web"]);
    assert.deepEqual(look({ ...NEXT, ...LOCK, ...inside("api", EXPRESS) }).apps.map(({ directory }) => directory), ["", "api"]);
  });

  it("servedBy: only for a backend in the root and a single static frontend", () => {
    const web = { ...VITE, ...LOCK };
    assert.equal(look({ ...FASTAPI, ...inside("web", web), ...inside("admin", web) }).servedBy, null);
    assert.equal(look({ ...FASTAPI, ...inside("web", { ...NEXT, ...LOCK }) }).servedBy, null);
    assert.equal(look({ ...NEXT, ...LOCK, ...inside("web", web) }).servedBy, null);
    assert.equal(look({ ...inside("api", FASTAPI), ...inside("web", web) }).servedBy, null);
  });

  it("deploy.json in the root is an app; the folder it builds is not proposed again, and one in a folder is ignored", () => {
    const deploy = json({ name: "toko", type: "node", node: "24", domains: ["toko.example.com"], port: 4500, directory: "apps/web", package: [".next"], start: ["node", "x.js"] });
    const { apps } = look({ "deploy.json": deploy, ...inside("apps/web", { ...NEXT, ...LOCK }), ...inside("apps/api", { ...EXPRESS, "deploy.json": json({ type: "static" }) }) }, "lain");
    assert.deepEqual(apps.map(({ directory, name, language, reason }) => [directory, name, language, reason]), [["", "toko", "node", "deploy.json yang sudah ada"], ["apps/api", "lain-api", "node", "Express, dari package.json"]]);
  });
});

describe("names and addresses", () => {
  it("names are valid, different, and never panel", () => {
    const names = (/** @type {string} */ repo, /** @type {string[]} */ ...folders) => look(Object.assign({}, FASTAPI, ...folders.map((folder) => inside(folder, EXPRESS))), repo).apps.map(({ name }) => name);
    assert.deepEqual(names("Toko_Buku.id", "web", "apps/web", "apps/API_v2"), ["toko-buku-id", "toko-buku-id-web", "toko-buku-id-api-v2", "toko-buku-id-web-2"]);
    assert.deepEqual(names("panel", "web"), ["panel-2", "panel-web"]);
    for (const repo of ["", "123", "-", "a", "x".repeat(100), "9-lives", "日本"]) {
      const all = names(repo, "web", "a/web", "b/web", "_", `c/${"y".repeat(90)}`);
      assert.equal(new Set(all).size, 6);
      for (const name of all) assert.match(name, NAME_RE);
    }
  });

  it("Vite: the addresses of its proxy, not those inside its settings", () => {
    const config = 'export default defineConfig({\n  server: {\n    proxy: {\n      "/graphql": { target: "http://localhost:4000", headers: { "/inner": "x" } },\n      \'^/files/.*\': "http://localhost:4000",\n      "^/(a|b)": "http://localhost:4000",\n    },\n  },\n  other: { "/outside": 1 },\n});\n';
    const { apps } = look({ ...inside("web", { ...VITE, ...LOCK, "vite.config.ts": config }), ...inside("api", EXPRESS) });
    assert.deepEqual(app(apps, "api").paths, ["/graphql", "/files"]);
  });

  it("several backends: no address twice, the one called api first; without a frontend nothing is divided", () => {
    const both = { ...inside("admin", EXPRESS), ...inside("api", EXPRESS) };
    const { apps } = look({ ...both, ...inside("web", { ...NEXT, ...LOCK }) });
    assert.deepEqual(["admin", "api"].map((folder) => app(apps, folder).paths), [[], ["/api"]]);
    assert.deepEqual(look(both).apps.map(({ paths }) => paths), [[], []]);
  });

  it("a page of the frontend below an address of the backend: path-hides-page", () => {
    const warned = (/** @type {Files} */ files) => look({ ...inside("web", { ...NEXT, ...LOCK, ...files }), ...inside("api", EXPRESS) }).apps.find(({ directory }) => directory === "web")?.warnings.find(({ code }) => code === "path-hides-page")?.text;
    assert.match(warned({ "src/app/api/hello/route.ts": 1 }) ?? "", /src\/app\/api .*\/api .*folder api/);
    assert.match(warned({ "pages/api.ts": 1 }) ?? "", /pages\/api/);
    assert.equal(warned({ "src/app/apix/page.tsx": 1, "src/api/client.ts": 1 }), undefined);
  });
});

describe("hostile input", () => {
  it("odd names, a broken package.json and too many folders: the other apps are still proposed", () => {
    const { apps, more, unusable } = look({
      ...inside("my app", EXPRESS), ...inside("it's", EXPRESS), ...inside("a\nb\u001b", EXPRESS), ...inside('"q"', EXPRESS), ...inside("-rf", EXPRESS), ...inside("apps/$(x)", EXPRESS), ...inside("apps/-w", EXPRESS),
      "broken/package.json": "{ broken", ...inside("web", { ...NEXT, ...LOCK }), ...inside("api", EXPRESS),
      ...Object.assign({}, ...Array.from({ length: 6 }, (_, i) => inside(`z${i}`, EXPRESS))),
    });
    assert.deepEqual(apps.map(({ directory, role }) => [directory, role]), [["api", "backend"], ["broken", "library"], ["web", "frontend"], ["z0", "backend"], ["z1", "backend"], ["z2", "backend"]]);
    assert.ok(codes(app(apps, "broken")).includes("package-json-invalid"));
    assert.deepEqual(more, ["z3", "z4", "z5"]);
    assert.equal(unusable.length, 7);
    assert.doesNotMatch(unusable.join(""), /\p{C}/u);
    assertValid(apps);
  });

  it("malformed entries, __proto__ and wrong types change nothing", () => {
    const tree = /** @type {any} */ ([null, {}, { path: 1 }, { path: "__proto__/package.json", size: 1 }, { path: "constructor/package.json", size: 1 }]);
    assert.deepEqual(appFolders(tree).folders, ["__proto__", "constructor"]);
    assert.deepEqual(inTree(tree, "constructor"), [{ path: "package.json", size: 1 }]);
    const deep = `${"[".repeat(60_000)}${"]".repeat(60_000)}`;
    for (const value of ['{"toString":1}', "5", "null", '["a",{},null,"**/**/**/**/**/**"]', '{"packages":{"x":1}}', deep]) {
      for (const field of ["workspaces", "name", "scripts", "dependencies", "engines", "packageManager"]) {
        const text = `{"workspaces":["*"],"${field}":${value}}`;
        JSON.stringify(look({ "package.json": text, "a/package.json": text, ...inside("web", NEXT), "deploy.json": `{"name":${value},"directory":${value},"root":${value},"package":${value},"type":"php"}` }));
        JSON.stringify(look({ "package.json": text, "a/package.json": text, ...inside("web", NEXT) }));
      }
    }
    assert.equal(/** @type {any} */ ({}).member, undefined);
  });

  it("names of folders cannot add commands to build or start", () => {
    for (const name of ["$(x)", "a;b", "a b", "`x`", "a&&b", "-o", "a|b", "'x'", "..", "a\nb"]) {
      const { apps } = look({ "package.json": json({ workspaces: ["*", "apps/*", `${name}/*`] }), ...LOCK, ...inside(name, { ...EXPRESS, "package.json": json({ name: "bad", scripts: { build: "x", start: "node a.js" } }) }), ...inside("web", { "package.json": json({ dependencies: { next: "16", bad: "*" } }) }) });
      assert.deepEqual(apps.map(({ directory }) => directory), ["web"], name);
      assert.doesNotMatch(JSON.stringify(apps[0]?.manifest), /[$;`|']|a b|\.\./, name);
    }
  });

  /**
   * Under a second on a quiet machine, for the root and up to six folders together. A busy one gets two more tries;
   * something quadratic in 100,000 files or 256 KB still goes far beyond the limit.
   * @param {string} label @param {() => unknown} fn
   */
  function fast(label, fn) {
    let ms = Infinity;
    for (let tries = 0; tries < 3 && ms >= 4000; tries++) {
      const start = performance.now();
      fn();
      ms = performance.now() - start;
    }
    assert.ok(ms < 4000, `${label}: ${Math.round(ms)} ms`);
  }

  it("100,000 files finish quickly, whether they are folders with an app or all in the same six", () => {
    const root = json({ workspaces: ["*", "*/*"] });
    for (const name of [
      (/** @type {number} */ i) => `f${i}/package.json`, (/** @type {number} */ i) => `apps/f${i}/package.json`, (/** @type {number} */ i) => `x y${i}/package.json`,
      (/** @type {number} */ i) => `app${i % 6}/src/f${i}.ts`, (/** @type {number} */ i) => `app${i % 6}/src/app/api${i}/${"a/".repeat(50)}page.tsx`, (/** @type {number} */ i) => `app0/public/uploads/x${i}/.gitkeep`,
    ]) {
      /** @type {Files} */
      const repo = { "package.json": root };
      for (let i = 0; i < 6; i++) Object.assign(repo, inside(`app${i}`, i % 2 ? NEXT : EXPRESS));
      const tree = [...treeOf(repo), ...Array.from({ length: 100_000 }, (_, i) => ({ path: name(i), size: 10 }))];
      fast(name(1).slice(0, 40), () => {
        const { apps, more, unusable } = look(repo, "toko", tree);
        assert.ok(apps.length <= 6 && more.length <= 50 && unusable.length <= 50);
      });
    }
  });

  it("256 KB files made to slow patterns down finish quickly", () => {
    const N = 256 * 1024;
    for (const fill of ["rewrites ", "source: '/a", "source: '/a'", "source:", "destination: '", "proxy: {", "proxy:", "{", '"/', '"/a": ', "/", " ", "redirects", "packages:\n", "- a\n", "- ", "[a,", "**/", "outputFileTracingRoot\n"]) {
      for (const head of ["", "rewrites ", "proxy: {", "packages:\n"]) {
        const text = (head + fill.repeat(Math.ceil(N / fill.length))).slice(0, N);
        const files = { "next.config.js": text, "vite.config.ts": text, ".env.example": text, "composer.json": text };
        fast(JSON.stringify(head + fill), () => look({ "package.json": json({}), "pnpm-workspace.yaml": text, ...inside("web", { ...NEXT, ...files }), ...inside("api", { ...LARAVEL, ".env.example": text }) }));
      }
    }
    const patterns = Array.from({ length: 20_000 }, (_, i) => `**/**/**/**/a*${i}`);
    fast("patterns", () => look({ "package.json": JSON.stringify({ workspaces: patterns }), ...inside("a/web", NEXT), ...inside("a/api", EXPRESS) }));
  });
});
