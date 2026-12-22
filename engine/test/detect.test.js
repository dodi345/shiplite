// @ts-check
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { detect, filesToRead } from "../lib/detect.js";
import { parseManifest } from "../lib/manifest.js";

/** @typedef {ReturnType<typeof detect>} Detection */

const CATALOG = { node: ["22", "24"], php: ["8.6"], python: ["3.12", "3.13"], go: [] };

/**
 * Fake repository: a string value is the file content, a number a file of that size whose content does not matter. Only
 * files requested by filesToRead are passed on, as the engine does.
 * @param {Record<string, string | number>} repo
 * @param {typeof CATALOG} [catalog]
 */
function run(repo, catalog = CATALOG) {
  const tree = Object.entries(repo).map(([path, v]) => ({ path, size: typeof v === "number" ? v : Buffer.byteLength(v) }));
  /** @type {Record<string, string>} */
  const files = {};
  for (const path of filesToRead(tree)) if (typeof repo[path] === "string") files[path] = /** @type {string} */ (repo[path]);
  return detect({ tree, files, catalog });
}

/** @param {object} value */
const json = (value) => JSON.stringify(value, null, 2);
/** @param {Detection} r */
const codes = (r) => r.warnings.map((w) => w.code);
/** @param {Detection} r @param {string} code */
const text = (r, code) => r.warnings.find((w) => w.code === code)?.text ?? "";

/**
 * Fills in name, domains and port like the panel, then runs the same check as a deployment.
 * @param {Detection} r
 * @param {string[]} [start] filled in by the user when start is needed
 */
function parsed(r, start) {
  const service = r.manifest.type !== "static";
  const raw = JSON.parse(JSON.stringify(r.manifest).replaceAll("{port}", "4900"));
  for (const key of ["name", "domains", "port"]) assert.equal(key in raw, false, `${key} must not be in the proposal`);
  return parseManifest({ ...raw, ...(start ? { start } : {}), name: "example", domains: ["app.example.com"], ...(service ? { port: 4900 } : {}) });
}

const NODE_SERVER = "const port = process.env.PORT || 3000;\napp.listen(port, '127.0.0.1');\n";
const LISTEN = "listen.env";

/** @type {Record<string, { repo: Record<string, string | number>, language: string, framework: string | null, reason: string, manifest: object }>} */
const STARTERS = {
  "Next.js (create-next-app, standalone)": {
    repo: {
      "package.json": json({ scripts: { build: "next build", start: "next start" }, dependencies: { next: "16.5.3", react: "19.3.1" } }),
      "package-lock.json": 10,
      "next.config.ts": 'const nextConfig: NextConfig = {\n  output: "standalone",\n};\nexport default nextConfig;\n',
      "app/page.tsx": 10,
      "public/next.svg": 10,
    },
    language: "node",
    framework: "next",
    reason: "Next.js, dari package.json",
    manifest: {
      type: "node",
      node: "24",
      build: `npm ci && npm run build && cp -r public .next/standalone/ && cp -r .next/static .next/standalone/.next/ && echo HOSTNAME=127.0.0.1 > .next/standalone/${LISTEN}`,
      package: [".next/standalone"],
      start: ["node", `--env-file=.next/standalone/${LISTEN}`, ".next/standalone/server.js"],
      health: "/",
      memory: "400M",
    },
  },
  "Astro static (npm create astro)": {
    repo: {
      "package.json": json({ scripts: { build: "astro build" }, dependencies: { astro: "^7.5.2" } }),
      "package-lock.json": 10,
      "astro.config.mjs": "export default defineConfig({});\n",
      "src/pages/index.astro": 10,
      "src/pages/404.astro": 10,
    },
    language: "static",
    framework: "astro",
    reason: "Astro, dari package.json",
    manifest: {
      type: "static",
      node: "24",
      build: "npm ci && npm run build",
      package: ["dist"],
      root: "dist",
      clean_urls: true,
      not_found: "404.html",
      immutable: ["/_astro/*"],
    },
  },
  "Astro with @astrojs/node": {
    repo: {
      "package.json": json({ scripts: { build: "astro build" }, dependencies: { astro: "^7.5.2", "@astrojs/node": "^11.0.0" } }),
      "package-lock.json": 10,
      "astro.config.mjs": 'import node from "@astrojs/node";\nexport default defineConfig({\n  adapter: node({ mode: "standalone" }),\n});\n',
    },
    language: "node",
    framework: "astro",
    reason: "Astro, dari package.json",
    manifest: {
      type: "node",
      node: "24",
      build: `npm ci && npm run build && npm prune --omit=dev && echo HOST=127.0.0.1 > dist/${LISTEN}`,
      package: ["dist", "package.json", "node_modules"],
      start: ["node", `--env-file=dist/${LISTEN}`, "dist/server/entry.mjs"],
      health: "/",
      memory: "300M",
    },
  },
  "Nuxt (nuxi init)": {
    repo: {
      "package.json": json({ type: "module", scripts: { build: "nuxt build" }, dependencies: { nuxt: "^4.7.1", vue: "^3.5.46" } }),
      "package-lock.json": 10,
      "nuxt.config.ts": "export default defineNuxtConfig({\n  devtools: { enabled: true }\n})\n",
    },
    language: "node",
    framework: "nuxt",
    reason: "Nuxt, dari package.json",
    manifest: {
      type: "node",
      node: "24",
      build: `npm ci && npm run build && echo HOST=127.0.0.1 > .output/${LISTEN}`,
      package: [".output"],
      start: ["node", `--env-file=.output/${LISTEN}`, ".output/server/index.mjs"],
      health: "/",
      memory: "400M",
    },
  },
  "SvelteKit with the Node adapter": {
    repo: {
      "package.json": json({ type: "module", scripts: { build: "vite build" }, devDependencies: { "@sveltejs/kit": "^3.2.0", "@sveltejs/adapter-node": "^6.0.0", vite: "^8.0.0" } }),
      "package-lock.json": 10,
      "svelte.config.js": "import adapter from '@sveltejs/adapter-node';\n",
    },
    language: "node",
    framework: "svelte",
    reason: "SvelteKit, dari package.json",
    manifest: {
      type: "node",
      node: "24",
      build: `npm ci && npm run build && printf 'HOST=127.0.0.1\\nPROTOCOL_HEADER=x-forwarded-proto\\nHOST_HEADER=x-forwarded-host\\n' > build/${LISTEN}`,
      package: ["build", "package.json"],
      start: ["node", `--env-file=build/${LISTEN}`, "build/index.js"],
      health: "/",
      memory: "300M",
    },
  },
  "SvelteKit static": {
    repo: {
      "package.json": json({ type: "module", scripts: { build: "vite build" }, devDependencies: { "@sveltejs/kit": "^3.2.0", "@sveltejs/adapter-static": "^4.0.0", vite: "^8.0.0" } }),
      "package-lock.json": 10,
      "vite.config.ts": "import adapter from '@sveltejs/adapter-static';\n  adapter: adapter({ fallback: '200.html' })\n",
    },
    language: "static",
    framework: "svelte",
    reason: "SvelteKit, dari package.json",
    manifest: { type: "static", node: "24", build: "npm ci && npm run build", package: ["build"], root: "build", clean_urls: true, not_found: "200.html", immutable: ["/_app/immutable/*"] },
  },
  "Vite + React (npm create vite)": {
    repo: {
      "package.json": json({ type: "module", scripts: { build: "tsc -b && vite build" }, dependencies: { react: "^19.3.1" }, devDependencies: { vite: "^8.4.5" } }),
      "package-lock.json": 10,
      "vite.config.ts": "export default defineConfig({\n  plugins: [react()],\n})\n",
      "index.html": 10,
    },
    language: "static",
    framework: "react",
    reason: "React dengan Vite, dari package.json",
    manifest: { type: "static", node: "24", build: "npm ci && npm run build", package: ["dist"], root: "dist", spa: true, immutable: ["/assets/*"] },
  },
  "Vite + Vue, custom outDir": {
    repo: {
      "package.json": json({ scripts: { build: "vite build" }, dependencies: { vue: "^3.5.48" }, devDependencies: { vite: "^8.4.5" } }),
      "package-lock.json": 10,
      "vite.config.ts": "export default defineConfig({\n  build: { outDir: './output' },\n})\n",
      "index.html": 10,
    },
    language: "static",
    framework: "vue",
    reason: "Vue dengan Vite, dari package.json",
    manifest: { type: "static", node: "24", build: "npm ci && npm run build", package: ["output"], root: "output", spa: true, immutable: ["/assets/*"] },
  },
  "Express (express-generator)": {
    repo: {
      "package.json": json({ scripts: { start: "node ./bin/www" }, dependencies: { express: "~5.3.0" } }),
      "package-lock.json": 10,
      "app.js": 10,
      "bin/www": NODE_SERVER,
      "public/index.html": 10,
      "routes/index.js": 10,
      "test/app.test.js": 10,
      ".gitignore": 10,
      "README.md": 10,
    },
    language: "node",
    framework: "express",
    reason: "Express, dari package.json",
    manifest: {
      type: "node",
      node: "24",
      build: "npm ci && npm prune --omit=dev",
      package: ["package.json", "node_modules", "bin", "public", "routes", "app.js"],
      start: ["node", "bin/www"],
      health: "/",
      memory: "300M",
    },
  },
  "Fastify with TypeScript": {
    repo: {
      "package.json": json({ scripts: { build: "tsc", start: "NODE_ENV=production node --enable-source-maps dist/server.js" }, dependencies: { fastify: "^5.0.0" }, devDependencies: { typescript: "^6.0.0" } }),
      "package-lock.json": 10,
      "src/server.ts": 'app.get("/healthz", async () => "ok");\napp.listen({ port: Number(process.env.PORT) });\n',
      "public/logo.svg": 10,
    },
    language: "node",
    framework: "fastify",
    reason: "Fastify, dari package.json",
    manifest: {
      type: "node",
      node: "24",
      build: "npm ci && npm run build && npm prune --omit=dev",
      package: ["dist", "package.json", "node_modules", "public"],
      start: ["node", "--enable-source-maps", "dist/server.js"],
      health: "/healthz",
      memory: "300M",
    },
  },
  "NestJS (nest new)": {
    repo: {
      "package.json": json({ type: "module", scripts: { build: "nest build", start: "nest start", "start:prod": "node dist/main" }, dependencies: { "@nestjs/core": "^12.0.1", "@nestjs/platform-express": "^12.0.1" } }),
      "package-lock.json": 10,
      "src/main.ts": "await app.listen(process.env.PORT ?? 3000);\n",
    },
    language: "node",
    framework: "nestjs",
    reason: "NestJS, dari package.json",
    manifest: {
      type: "node",
      node: "24",
      build: "npm ci && npm run build && npm prune --omit=dev",
      package: ["dist", "package.json", "node_modules"],
      start: ["node", "dist/main.js"],
      health: "/",
      memory: "300M",
    },
  },
  "Hono on Node (create-hono)": {
    repo: {
      "package.json": json({ type: "module", scripts: { build: "tsc", start: "node dist/index.js" }, dependencies: { "@hono/node-server": "^2.1.4", hono: "^5.0.0" } }),
      "package-lock.json": 10,
      "pnpm-workspace.yaml": 10,
      "src/index.ts": "serve({\n  fetch: app.fetch,\n  port: 3000\n}, (info) => {\n  console.log(`http://localhost:${info.port}`)\n})\n",
    },
    language: "node",
    framework: "hono",
    reason: "Hono, dari package.json",
    manifest: {
      type: "node",
      node: "24",
      build: "npm ci && npm run build && npm prune --omit=dev",
      package: ["dist", "package.json", "node_modules"],
      start: ["node", "dist/index.js"],
      health: "/",
      memory: "300M",
    },
  },
  "Hono on Bun (create-hono)": {
    repo: {
      "package.json": json({ scripts: { dev: "bun run --hot src/index.ts" }, dependencies: { hono: "^5.0.0" }, devDependencies: { "@types/bun": "latest" } }),
      "bun.lock": 10,
      "src/index.ts": "export default app\n",
    },
    language: "bun",
    framework: "hono",
    reason: "Hono dengan Bun, dari package.json",
    manifest: {
      type: "binary",
      bun: "1.5",
      build: "bun install --frozen-lockfile && bun build --compile --minify-whitespace --minify-syntax --target=bun-linux-x64-baseline --outfile server src/index.ts",
      package: ["server"],
      start: ["./server"],
      health: "/",
      memory: "256M",
    },
  },
  "Elysia (bun create elysia)": {
    repo: {
      "package.json": json({ type: "module", scripts: { start: "bun run main.ts" }, dependencies: { elysia: "1" }, devDependencies: { "@types/bun": "1" } }),
      "bun.lock": 10,
      "main.ts": "const app = new Elysia().get('/', () => 'ok').listen(8080);\n",
      "server/routes.ts": 10,
    },
    language: "bun",
    framework: "elysia",
    reason: "Elysia, dari package.json",
    manifest: {
      type: "binary",
      bun: "1.5",
      build: "bun install --frozen-lockfile && bun build --compile --minify-whitespace --minify-syntax --target=bun-linux-x64-baseline --outfile server-app main.ts",
      package: ["server-app"],
      start: ["./server-app"],
      health: "/",
      memory: "256M",
    },
  },
  "Laravel (laravel new)": {
    repo: {
      "composer.json": json({ require: { php: "^8.3", "laravel/framework": "^13.17" } }),
      "package.json": json({ type: "module", scripts: { build: "vite build" }, devDependencies: { vite: "^8.0.0", "laravel-vite-plugin": "^3.1" } }),
      "app/Models/User.php": 10,
      artisan: 10,
      "bootstrap/app.php": 10,
      "config/app.php": 10,
      "database/migrations/0001_01_01_000000_create_users_table.php": 10,
      "public/index.php": 10,
      "resources/views/welcome.blade.php": 10,
      "routes/web.php": 10,
      "storage/logs/.gitignore": 10,
      "tests/TestCase.php": 10,
      "phpunit.xml": 10,
      "vite.config.js": 10,
      ".env.example": "APP_NAME=Laravel\nAPP_KEY=\nVITE_APP_NAME=\"${APP_NAME}\"\n",
    },
    language: "php",
    framework: "laravel",
    reason: "Laravel, dari composer.json",
    manifest: {
      type: "php",
      php: "8.6",
      node: "24",
      build: "composer install --no-dev --optimize-autoloader --no-interaction && npm install && npm run build",
      package: ["app", "bootstrap", "config", "database", "public", "resources", "routes", "artisan", "composer.json", "vendor"],
      root: "public",
      health: "/up",
      shared: ["storage"],
      memory: "300M",
      required_env: ["APP_KEY"],
    },
  },
  "PHP with Composer (Slim)": {
    repo: {
      "composer.json": json({ require: { php: "^8.1", "slim/slim": "^4.0" } }),
      "public/index.php": 10,
      "src/App.php": 10,
    },
    language: "php",
    framework: null,
    reason: "PHP, dari composer.json",
    manifest: {
      type: "php",
      php: "8.6",
      build: "composer install --no-dev --optimize-autoloader --no-interaction",
      package: ["composer.json", "vendor", "public", "src"],
      root: "public",
      health: "/",
      memory: "300M",
    },
  },
  "Plain PHP": {
    repo: { "index.php": 10, "team.php": 10, "assets/style.css": 10, "README.md": 10 },
    language: "php",
    framework: null,
    reason: "PHP, dari index.php",
    manifest: { type: "php", php: "8.6", package: ["assets", "index.php", "team.php"], root: ".", health: "/", memory: "300M" },
  },
  "Django (django-admin startproject)": {
    repo: {
      "manage.py": "    os.environ.setdefault('DJANGO_SETTINGS_MODULE', 'mysite.settings')\n",
      "mysite/__init__.py": 0,
      "mysite/settings.py": "ALLOWED_HOSTS = []\nDATABASES = {\n        'ENGINE': 'django.db.backends.sqlite3',\n        'NAME': BASE_DIR / 'db.sqlite3',\n}\n",
      "mysite/wsgi.py": "application = get_wsgi_application()\n",
      "requirements.txt": "Django==6.1.4\n",
    },
    language: "python",
    framework: "django",
    reason: "Django, dari manage.py",
    manifest: {
      type: "python",
      python: "3.12",
      build: "python -m pip install --no-cache-dir --target vendor -r requirements.txt && python -m pip install --no-cache-dir --target vendor gunicorn",
      package: ["vendor", "mysite", "manage.py"],
      start: ["python", "-m", "gunicorn", "--workers", "2", "--bind", "127.0.0.1:{port}", "mysite.wsgi:application"],
      health: "/",
      shared: ["data"],
      memory: "300M",
    },
  },
  "Flask (app.py)": {
    repo: {
      "app.py": 'from flask import Flask\napp = Flask(__name__)\n\n@app.route("/")\ndef hello():\n    return "ok"\n',
      "requirements.txt": "flask>=3\ngunicorn==27.0.1\n",
      "templates/index.html": 10,
    },
    language: "python",
    framework: "flask",
    reason: "Flask, dari requirements.txt",
    manifest: {
      type: "python",
      python: "3.12",
      build: "python -m pip install --no-cache-dir --target vendor -r requirements.txt",
      package: ["vendor", "templates", "app.py"],
      start: ["python", "-m", "gunicorn", "--workers", "2", "--bind", "127.0.0.1:{port}", "app:app"],
      health: "/",
      memory: "300M",
    },
  },
  "Flask with create_app (flaskr tutorial)": {
    repo: {
      "flaskr/__init__.py": "def create_app(test_config=None):\n    app = Flask(__name__, instance_relative_config=True)\n    @app.route('/hello')\n",
      "flaskr/db.py": 10,
      "pyproject.toml": '[project]\nname = "flaskr"\nversion = "1.0.0"\ndependencies = [\n    "flask",\n]\n\n[build-system]\nrequires = ["flit_core<4"]\n',
      "tests/conftest.py": 10,
    },
    language: "python",
    framework: "flask",
    reason: "Flask, dari pyproject.toml",
    manifest: {
      type: "python",
      python: "3.12",
      build: "python -m pip install uv && uv pip install --target vendor -r pyproject.toml waitress",
      package: ["vendor", "flaskr"],
      start: ["python", "-m", "waitress", "--listen=127.0.0.1:{port}", "--call", "flaskr:create_app"],
      health: "/",
      shared: ["instance"],
      memory: "300M",
    },
  },
  "FastAPI (app/main.py)": {
    repo: {
      "app/__init__.py": 0,
      "app/main.py": "from fastapi import FastAPI\n\napp = FastAPI()\n\n@app.get('/items')\n",
      "requirements.txt": "fastapi[standard]>=0.113.0,<0.200.0\n",
    },
    language: "python",
    framework: "fastapi",
    reason: "FastAPI, dari requirements.txt",
    manifest: {
      type: "python",
      python: "3.12",
      build: "python -m pip install --no-cache-dir --target vendor -r requirements.txt && python -m pip install --no-cache-dir --target vendor uvicorn",
      package: ["vendor", "app"],
      start: ["python", "-m", "uvicorn", "app.main:app", "--host", "127.0.0.1", "--port", "{port}"],
      health: "/docs",
      memory: "300M",
    },
  },
  "Go (main.go in the root)": {
    repo: { "go.mod": "module example.com/acme/shop\n\ngo 1.27.1\n", "main.go": 'http.ListenAndServe("127.0.0.1:"+os.Getenv("PORT"), nil)\n', "templates/index.html": 10 },
    language: "go",
    framework: null,
    reason: "Go, dari go.mod",
    manifest: { type: "binary", go: "1.27", build: "CGO_ENABLED=0 go build -o shop .", package: ["shop", "templates"], start: ["./shop"], health: "/", memory: "128M" },
  },
  "Go (cmd/<name>)": {
    repo: { "go.mod": "module shop\n\ngo 1.26\n", "cmd/api/main.go": 'mux.HandleFunc("GET /healthz", ok)\naddr := "127.0.0.1:" + os.Getenv("PORT")\n', "api/handler.go": 10 },
    language: "go",
    framework: null,
    reason: "Go, dari go.mod",
    manifest: { type: "binary", go: "1.26", build: "CGO_ENABLED=0 go build -o api-app ./cmd/api", package: ["api-app"], start: ["./api-app"], health: "/healthz", memory: "128M" },
  },
  "Rust (cargo new)": {
    repo: { "Cargo.toml": '[package]\nname = "shop-api"\nversion = "0.1.0"\nedition = "2024"\n\n[dependencies]\naxum = "0.8"\n', "Cargo.lock": 10, "src/main.rs": 'let port = std::env::var("PORT");\nTcpListener::bind(("127.0.0.1", port))\n' },
    language: "rust",
    framework: null,
    reason: "Rust, dari Cargo.toml",
    manifest: { type: "binary", rust: "1.100", build: "cargo build --release --locked && cp target/release/shop-api shop-api", package: ["shop-api"], start: ["./shop-api"], health: "/", memory: "128M" },
  },
  "Plain HTML": {
    repo: { "index.html": 10, "css/style.css": 10, "README.md": 10, ".gitignore": 10 },
    language: "static",
    framework: null,
    reason: "HTML, dari index.html",
    manifest: { type: "static", package: ["css", "index.html"], root: ".", clean_urls: true },
  },
};

describe("detect: starter project of every framework", () => {
  for (const [name, c] of Object.entries(STARTERS)) {
    it(name, () => {
      const r = run(c.repo);
      assert.equal(r.language, c.language);
      assert.equal(r.framework, c.framework);
      assert.equal(r.reason, c.reason);
      assert.deepEqual(r.manifest, c.manifest);
      assert.deepEqual(r.existing, { deployJson: null, deployJsonProblems: [], workflow: false });
    });
  }

  it("every proposal passes parseManifest once name, domains and port are filled in", () => {
    for (const c of Object.values(STARTERS)) parsed(run(c.repo));
  });

  it("the memory limit follows the language; a static site has none", () => {
    for (const c of Object.values(STARTERS)) {
      const { manifest } = run(c.repo);
      assert.equal("memory" in manifest, manifest.type !== "static");
    }
  });

  it("complete starters raise no needless warnings", () => {
    for (const name of ["Astro static (npm create astro)", "Vite + React (npm create vite)", "Express (express-generator)", "Flask (app.py)", "Go (main.go in the root)", "Rust (cargo new)", "Plain HTML"]) {
      assert.deepEqual(run(STARTERS[name].repo).warnings, [], name);
    }
  });
});

describe("detect: framework warnings", () => {
  const next = STARTERS["Next.js (create-next-app, standalone)"].repo;

  it("Next.js without standalone output works unchanged with next start; the warning only advises a smaller package", () => {
    const r = run({ ...next, "next.config.ts": 'const nextConfig = {\n  // output: "standalone",\n};\n' });
    assert.deepEqual(r.manifest, {
      type: "node",
      node: "24",
      build: "npm ci && npm run build && npm prune --omit=dev && rm -rf .next/cache",
      package: [".next", "node_modules", "package.json", "next.config.ts", "public"],
      start: ["node", "node_modules/next/dist/bin/next", "start", "-H", "127.0.0.1"],
      health: "/",
      memory: "400M",
    });
    assert.deepEqual(codes(r), ["next-standalone"]);
    assert.match(text(r, "next-standalone"), /next\.config\.ts/);
    assert.doesNotMatch(text(r, "next-standalone"), /gagal/);
    parsed(r);
    assert.deepEqual(codes(run(next)), []);
    const bare = run({ "package.json": json({ dependencies: { next: "16" } }), "package-lock.json": 1 });
    assert.match(text(bare, "next-standalone"), /next\.config\.js/);
    assert.match(bare.manifest.build, /npx next build/);
    assert.deepEqual(bare.manifest.package, [".next", "node_modules", "package.json"]);
  });

  it("Next.js config that imports a local file or a dev dependency still loads at run time", () => {
    const config = 'import "./src/env.js";\nimport analyzer from "@next/bundle-analyzer";\nimport "../outside.js";\nexport default {};\n';
    const pkg = { scripts: { build: "next build" }, dependencies: { next: "16" }, devDependencies: { "@next/bundle-analyzer": "16" } };
    const r = run({ "package.json": json(pkg), "package-lock.json": 1, "next.config.js": config, "src/env.js": 1 });
    assert.ok(r.manifest.package.includes("src/env.js"));
    assert.doesNotMatch(r.manifest.build, /prune/);
    parsed(r);
  });

  it('Next.js with output: "export": static site in out', () => {
    const r = run({ ...next, "next.config.ts": "const c = {\n  output: 'export',\n};\n" });
    assert.equal(r.language, "static");
    assert.equal(parsed(r).type, "static");
    assert.equal(r.manifest.root, "out");
  });

  it("Astro: static; with @astrojs/node: Node; other adapters raise a warning", () => {
    const base = STARTERS["Astro with @astrojs/node"].repo;
    assert.deepEqual(codes(run(base)), []);
    assert.deepEqual(codes(run({ ...base, "astro.config.mjs": 'adapter: node({ mode: "middleware" }),\n' })), ["astro-standalone"]);
    const vercel = run({ ...base, "package.json": json({ dependencies: { astro: "7", "@astrojs/vercel": "9" } }), "astro.config.mjs": "adapter: vercel(),\n" });
    assert.deepEqual(codes(vercel), ["adapter-unsupported"]);
  });

  it("SvelteKit with adapter-auto: the build selects the Node adapter, with a warning", () => {
    const r = run({
      "package.json": json({ scripts: { build: "vite build" }, devDependencies: { "@sveltejs/kit": "^3.2.0", "@sveltejs/adapter-auto": "^8.0.1", vite: "8" } }),
      "package-lock.json": 1,
      "vite.config.ts": "import adapter from '@sveltejs/adapter-auto';\n",
    });
    assert.match(r.manifest.build, /GCP_BUILDPACKS=1 npm run build/);
    assert.match(text(r, "sveltekit-adapter"), /@sveltejs\/adapter-node.*vite\.config\.ts/);
    parsed(r);
  });

  it("SvelteKit with adapter-auto and Yarn 4: the adapter variable is on the build command", () => {
    const r = run({
      "package.json": json({ packageManager: "yarn@4.9.1", scripts: { build: "vite build" }, devDependencies: { "@sveltejs/kit": "3", "@sveltejs/adapter-auto": "8", vite: "8" } }),
      "yarn.lock": 1,
      ".yarnrc.yml": 1,
    });
    assert.match(r.manifest.build, /^export YARN_NODE_LINKER=node-modules && corepack enable && yarn install --immutable && GCP_BUILDPACKS=1 yarn run build && /);
  });

  it("start script 'node server.js' is used; 'nest start' is not, start is requested", () => {
    const express = (/** @type {string} */ start) =>
      run({ "package.json": json({ scripts: { start }, dependencies: { express: "5" } }), "package-lock.json": 1, "server.js": NODE_SERVER, "lib/a.js": 1 });
    assert.deepEqual(express("node server.js").manifest.start, ["node", "server.js"]);
    assert.deepEqual(express("node server").manifest.start, ["node", "server.js"]);
    assert.deepEqual(express("node -r dotenv/config --env-file .env ./server.js --port 80").manifest.start, ["node", "--require=dotenv/config", "server.js", "--port", "80"]);
    for (const start of ["nest start", "nodemon server.js", "node server.js && echo x", "node $(curl x)", "node 'a b.js'", "FOO=1 node server.js", "node --eval x server.js"]) {
      const r = express(start);
      assert.equal("start" in r.manifest, false, start);
      assert.match(text(r, "start-needed"), /node/, start);
      parsed(r, ["node", "server.js"]);
    }
  });

  it("Nest without start:prod: start is requested", () => {
    const r = run({ "package.json": json({ scripts: { build: "nest build", start: "nest start" }, dependencies: { "@nestjs/core": "12" } }), "package-lock.json": 1, "src/main.ts": 1 });
    assert.equal("start" in r.manifest, false);
    assert.ok(codes(r).includes("start-needed"));
  });

  it("no start script: the main file is used, with a warning", () => {
    const r = run({ "package.json": json({ main: "./.", dependencies: { express: "5" } }), "package-lock.json": 1, "index.js": NODE_SERVER });
    assert.deepEqual(r.manifest.start, ["node", "index.js"]);
    assert.deepEqual(codes(r), ["start-guessed"]);
  });

  it("hard-coded port: the warning names file and port; database ports are ignored", () => {
    const hono = run(STARTERS["Hono on Node (create-hono)"].repo);
    assert.match(text(hono, "port-fixed"), /src\/index\.ts.*3000.*PORT/);
    const app = (/** @type {string} */ code) => codes(run({ "package.json": json({ scripts: { start: "node index.js" }, dependencies: { express: "5" } }), "package-lock.json": 1, "a.js": 1, "index.js": code }));
    assert.deepEqual(app("x"), []);
    const go = (/** @type {string} */ code) => codes(run({ "go.mod": "module a\ngo 1.27\n", "main.go": code }));
    assert.deepEqual(go('http.ListenAndServe(":8080", nil)\n'), ["port-fixed", "listen-all"]);
    assert.deepEqual(go('db := Config{Port: 5432}\nhttp.ListenAndServe("127.0.0.1:"+os.Getenv("PORT"), nil)\n'), []);
  });

  it("Bun: warnings about size (about 150 MB per release, three kept) and hostname 127.0.0.1", () => {
    const r = run(STARTERS["Hono on Bun (create-hono)"].repo);
    assert.match(text(r, "bun-size"), /150 MB.*tiga rilis/);
    assert.match(text(r, "bun-hostname"), /127\.0\.0\.1/);
  });

  it("Laravel: migration is only offered, never switched on", () => {
    const r = run(STARTERS["Laravel (laravel new)"].repo);
    assert.equal("release" in r.manifest, false);
    assert.equal("workers" in r.manifest, false);
    assert.match(text(r, "laravel-migration"), /php artisan migrate --force/);
    assert.match(text(r, "laravel-key"), /APP_KEY/);
  });

  it("Laravel: trustProxies line is given unless bootstrap/app.php already has it", () => {
    const base = STARTERS["Laravel (laravel new)"].repo;
    const open = run({ ...base, "bootstrap/app.php": "    ->withMiddleware(function (Middleware $middleware): void {\n        //\n    })\n" });
    assert.ok(text(open, "laravel-proxy").includes("$middleware->trustProxies(at: '127.0.0.1');"));
    assert.match(text(open, "laravel-proxy"), /bootstrap\/app\.php/);
    const ready = run({ ...base, "bootstrap/app.php": "        $middleware->trustProxies(at: '*');\n" });
    assert.equal(codes(ready).includes("laravel-proxy"), false);
  });

  it("Laravel with a committed vendor folder ships it once", () => {
    const r = run({ ...STARTERS["Laravel (laravel new)"].repo, "vendor/autoload.php": 1 });
    assert.equal(r.manifest.package.filter((/** @type {string} */ p) => p === "vendor").length, 1);
  });

  it("Symfony: prod environment at build time, values of a committed .env stay out of the result", () => {
    const repo = {
      "composer.json": json({ require: { php: ">=8.4", "symfony/framework-bundle": "8.0.*", "symfony/flex": "^2", "symfony/runtime": "8.0.*" } }),
      ".env": "APP_ENV=dev\nAPP_SECRET=SECRETVALUE\n",
      "bin/console": 1,
      "config/bundles.php": 1,
      "public/index.php": 1,
      "src/Kernel.php": 1,
      "tests/bootstrap.php": 1,
    };
    const r = run(repo);
    assert.equal(r.reason, "Symfony, dari composer.json");
    assert.deepEqual(r.manifest, {
      type: "php",
      php: "8.6",
      build: "export APP_ENV=prod && composer install --no-dev --optimize-autoloader --no-interaction && composer dump-env prod && php bin/console cache:warmup",
      package: ["composer.json", "vendor", "var/cache", ".env.local.php", "bin", "config", "public", "src"],
      root: "public",
      health: "/",
      memory: "300M",
    });
    assert.match(text(r, "symfony-env"), /APP_SECRET.*SYMFONY_TRUSTED_PROXIES/);
    assert.match(text(r, "symfony-var"), /var/);
    assert.doesNotMatch(JSON.stringify(r), /SECRETVALUE/);
    parsed(r);
    const mapped = run({ ...repo, "composer.json": json({ require: { "symfony/framework-bundle": "8.0.*", "symfony/flex": "^2", "symfony/asset-mapper": "8.0.*" } }) });
    assert.match(mapped.manifest.build, /&& php bin\/console asset-map:compile && php bin\/console cache:warmup$/);
    const plain = run({ ...repo, "composer.json": json({ require: { "symfony/framework-bundle": "8.0.*" } }) });
    assert.doesNotMatch(plain.manifest.build, /dump-env/);
    assert.match(text(plain, "symfony-env"), /APP_ENV=prod/);
    parsed(plain);
  });

  it("Rocket and Actix ports, binaries in src/bin", () => {
    const rust = (/** @type {string} */ deps, /** @type {string} */ main) =>
      codes(run({ "Cargo.toml": `[package]\nname = "a"\n[dependencies]\n${deps}\n`, "Cargo.lock": 1, "src/main.rs": main }));
    assert.deepEqual(rust('actix-web = "4"', '    .bind(("127.0.0.1", 8080))?\n'), ["port-fixed"]);
    assert.deepEqual(rust('rocket = "0.5"', "#[launch]\nfn rocket() -> _ {\n"), ["rocket-port"]);
    const bin = run({ "Cargo.toml": '[package]\nname = "a"\n', "Cargo.lock": 1, "src/lib.rs": 1, "src/bin/server.rs": "x", "src/bin/tool/main.rs": "x" });
    assert.match(bin.manifest.build, /cp target\/release\/server server$/);
    assert.deepEqual(codes(bin), ["many-programs"]);
  });

  it("start file that was not read is named; Fastify without a usable start gets its own example", () => {
    const pkg = (/** @type {object} */ scripts) => json({ scripts, dependencies: { fastify: "5" } });
    const unread = run({ "package.json": pkg({ start: "node lib/boot.js" }), "package-lock.json": 1, "lib/boot.js": "x" });
    assert.match(text(unread, "start-unchecked"), /lib\/boot\.js.*PORT/);
    const cli = run({ "package.json": pkg({ start: "fastify start -l info app.js" }), "package-lock.json": 1, "app.js": "x" });
    assert.match(text(cli, "start-needed"), /node_modules\/fastify-cli\/cli\.js start/);
    const open = run({ "package.json": pkg({ start: "node app.js" }), "package-lock.json": 1, "app.js": 'app.listen({ port: process.env.PORT, host: "0.0.0.0" })\n' });
    assert.deepEqual(codes(open), ["listen-all"]);
  });

  it("server frameworks count only as real dependencies", () => {
    const r = run({ "package.json": json({ scripts: { build: "vite build" }, dependencies: { react: "19" }, devDependencies: { vite: "8", express: "5" } }), "package-lock.json": 1, "index.html": 1 });
    assert.equal(r.framework, "react");
    assert.equal(r.language, "static");
  });

  it("Django: mentions ALLOWED_HOSTS, SQLite and static files; ready settings raise no warning", () => {
    const base = STARTERS["Django (django-admin startproject)"].repo;
    const r = run(base);
    assert.match(text(r, "django-hosts"), /127\.0\.0\.1/);
    assert.match(text(r, "django-sqlite"), /data/);
    assert.match(text(r, "django-static"), /WhiteNoise/);
    const ready = run({
      ...base,
      "requirements.txt": "django\ngunicorn\nwhitenoise\n",
      "mysite/settings.py": "ALLOWED_HOSTS = ['127.0.0.1', 'a.example.com']\nENGINE = 'django.db.backends.postgresql'\nSTATIC_ROOT = BASE_DIR / 'staticfiles'\n",
    });
    assert.deepEqual(ready.warnings, []);
    assert.match(ready.manifest.build, /PYTHONPATH=vendor python manage\.py collectstatic --noinput$/);
    assert.ok(ready.manifest.package.includes("staticfiles"));
    parsed(ready);
  });

  it("Django in a subfolder with requirements.txt in the root: gunicorn --chdir", () => {
    const r = run({ "requirements.txt": "django\ngunicorn\n", "web/manage.py": 1, "web/core/wsgi.py": 1, "web/core/settings.py": "x" });
    assert.deepEqual(r.manifest.start.slice(3, 5), ["--chdir", "web"]);
    parsed(r);
  });

  it("Python with uv.lock or poetry.lock uses the locked versions", () => {
    const py = '[project]\nrequires-python = ">=3.13"\ndependencies = ["fastapi[standard]", "uvicorn"]\n';
    const uv = run({ "pyproject.toml": py, "uv.lock": 1, "main.py": 'app = FastAPI()\n@app.get("/")\n' });
    assert.match(uv.manifest.build, /uv export --frozen/);
    assert.equal(uv.manifest.python, "3.13");
    assert.equal(uv.manifest.health, "/");
    parsed(uv);
    const poetry = run({ "pyproject.toml": '[tool.poetry.dependencies]\npython = "^3.12"\nflask = "^3.0"\n', "poetry.lock": 1, "app.py": "app = Flask(__name__)\n" });
    assert.match(poetry.manifest.build, /poetry export/);
    parsed(poetry);
  });

  it("Rust: name from [[bin]], workspace members, and a newer minimum version", () => {
    const bin = run({ "Cargo.toml": '[package]\nname = "a"\nrust-version = "1.101"\n[[bin]]\nname = "server"\npath = "src/main.rs"\n', "src/main.rs": "x" });
    assert.match(bin.manifest.build, /^cargo build --release && cp target\/release\/server server$/);
    assert.equal(bin.manifest.rust, "1.101");
    assert.match(text(bin, "lockfile-missing"), /Cargo\.lock/);
    const ws = run({ "Cargo.toml": '[workspace]\nmembers = ["crates/*"]\n', "crates/api/Cargo.toml": '[package]\nname = "api"\n', "crates/api/src/main.rs": "x", "crates/core/Cargo.toml": '[package]\nname = "core"\n', "crates/core/src/lib.rs": 1 });
    assert.match(ws.manifest.build, /target\/release\/api api$/);
    parsed(ws);
  });

  it("Go with several programs: one is chosen, the others are mentioned", () => {
    const r = run({ "go.mod": "module x\ngo 1.27\n", "cmd/migrate/main.go": "x", "cmd/server/main.go": "x" });
    assert.match(r.manifest.build, /\.\/cmd\/server$/);
    assert.deepEqual(codes(r), ["many-programs"]);
  });

  it("WordPress is reported as unsupported", () => {
    assert.ok(codes(run({ "index.php": 1, "wp-config-sample.php": 1, "wp-includes/a.php": 1 })).includes("wordpress"));
  });
});

describe("detect: package managers and versions", () => {
  /** @param {Record<string, string | number>} extra @param {object} [pkg] */
  const build = (extra, pkg = {}) =>
    run({ "package.json": json({ scripts: { build: "tsc", start: "node dist/index.js" }, dependencies: { express: "5" }, ...pkg }), "src/index.ts": "x", ...extra });

  it("the package manager follows the lock file; without one: npm install and a warning", () => {
    assert.match(build({ "package-lock.json": 1 }).manifest.build, /^npm ci && npm run build && npm prune/);
    assert.match(build({ "pnpm-lock.yaml": 1 }).manifest.build, /^pnpm install --frozen-lockfile && pnpm run build && pnpm prune --prod/);
    assert.match(build({ "yarn.lock": 1 }).manifest.build, /^yarn install --frozen-lockfile && yarn run build && yarn install .*--production/);
    assert.match(build({ "yarn.lock": 1 }, { packageManager: "yarn@4.9.1" }).manifest.build, /corepack enable && yarn install --immutable/);
    assert.match(build({ "bun.lock": 1 }).manifest.build, /^bun install --frozen-lockfile && bun run build/);
    const none = build({});
    assert.match(none.manifest.build, /^npm install && npm run build/);
    assert.deepEqual(codes(none), ["lockfile-missing"]);
    assert.match(build({ "package-lock.json": 1, "pnpm-lock.yaml": 1 }, { packageManager: "pnpm@10.1.0" }).manifest.build, /^pnpm install/);
    for (const lock of ["pnpm-lock.yaml", "yarn.lock", "bun.lock", "none.txt"]) parsed(build({ [lock]: 1 }));
  });

  it("language version outside the server catalog: nearest supported version, with a warning", () => {
    const node = (/** @type {string} */ range) => {
      const r = build({ "package-lock.json": 1 }, { engines: { node: range } });
      return [r.manifest.node, codes(r).includes("version-unsupported")];
    };
    assert.deepEqual(node(">=18"), ["24", false]);
    assert.deepEqual(node("^22.12.0 || ^20"), ["22", false]);
    assert.deepEqual(node("22.x"), ["22", false]);
    assert.deepEqual(node(">=20 <23"), ["22", false]);
    assert.deepEqual(node("18.x"), ["22", true]);
    assert.deepEqual(node(">=26"), ["24", true]);
    assert.deepEqual(node("not a version"), ["24", false]);
    const nvm = build({ "package-lock.json": 1, ".nvmrc": "v20.11.0\n" });
    assert.equal(nvm.manifest.node, "22");
    assert.match(text(nvm, "version-unsupported"), /\.nvmrc.*Node 20.*22 dan 24/);
    assert.equal(build({ "package-lock.json": 1, ".nvmrc": "lts/jod\n" }).manifest.node, "22");
    const php = run({ "composer.json": json({ require: { php: "~8.1.0" } }), "index.php": 1 });
    assert.equal(php.manifest.php, "8.6");
    assert.ok(codes(php).includes("version-unsupported"));
    const py = (/** @type {string} */ v) => run({ "requirements.txt": "flask\ngunicorn", "app.py": "app = Flask(__name__)", ".python-version": v });
    assert.deepEqual([py("3.13.1").manifest.python, codes(py("3.13.1"))], ["3.13", []]);
    assert.deepEqual([py("3.9").manifest.python, codes(py("3.9"))], ["3.12", ["version-unsupported"]]);
  });

  it("Yarn before version 4 has no prune command", () => {
    for (const packageManager of ["yarn@2.4.3", "yarn@3.8.0"]) assert.doesNotMatch(build({ "yarn.lock": 1 }, { packageManager }).manifest.build, /focus|--production/);
    assert.match(build({ "yarn.lock": 1 }, { packageManager: "yarn@4.9.1" }).manifest.build, /&& yarn workspaces focus --production$/);
    assert.doesNotMatch(build({ "yarn.lock": 1, ".yarnrc.yml": 1 }).manifest.build, /focus/);
  });

  it("nothing that belongs to the app is dropped from the package", () => {
    const html = run({ "index.html": 1, "changelog.html": 1, "docs/guide.html": 1, "vendor/bootstrap/a.css": 1, "examples/a.html": 1, "README.md": 1, "dump.sql": 1, ".npmrc": 1, "node_modules/a.js": 1 });
    assert.deepEqual(html.manifest.package, ["docs", "examples", "vendor", "changelog.html", "index.html"]);
    const php = run({ "index.php": 1, "vendor/lib.php": 1, "docs/a.html": 1, "dump.sql": 1 });
    assert.deepEqual(php.manifest.package, ["docs", "vendor", "index.php"]);
    const express = run({ "package.json": json({ scripts: { start: "node server.js" }, dependencies: { express: "5" } }), "package-lock.json": 1, "server.js": NODE_SERVER, "docs/swagger.json": 1, "vendor/x.js": 1, "schema.sql": 1, "readme-parser.js": 1, "tests/a.js": 1, "README.md": 1, LICENSE: 1 });
    assert.deepEqual(express.manifest.package, ["package.json", "node_modules", "docs", "vendor", "readme-parser.js", "schema.sql", "server.js"]);
    const django = run({ ...STARTERS["Django (django-admin startproject)"].repo, "docs/models.py": 1 });
    assert.ok(django.manifest.package.includes("docs"));
    const many = Object.fromEntries(Array.from({ length: 40 }, (_, i) => [`p${i}.html`, 1]));
    const site = run({ "index.html": 1, ".well-known/a": 1, ...many });
    assert.match(site.manifest.build, /--exclude=\.\*/);
    assert.match(site.manifest.build, /git archive HEAD \.well-known/);
    parsed(site);
  });

  it("requested versions are shown on one line", () => {
    const r = build({ "package-lock.json": 1, ".nvmrc": "18\n\t18\n" });
    assert.match(text(r, "version-unsupported"), /Node 18 18,/);
  });

  it("node_modules is shipped when there are dependencies", () => {
    assert.ok(build({ "package-lock.json": 1 }).manifest.package.includes("node_modules"));
  });
});

describe("detect: .env.example, deploy.json and workflow", () => {
  it(".env.example: names only; VITE_, NEXT_PUBLIC_, PUBLIC_ marked buildTime; values are nowhere in the result", () => {
    const r = run({
      "index.html": 1,
      ".env.example":
        "# COMMENT=SECRET0\nDATABASE_URL=postgres://u:SECRET1@h/db\nexport API_KEY = 'SECRET2'\nVITE_A=SECRET3\nNEXT_PUBLIC_B=SECRET4\nPUBLIC_C=SECRET5\n" +
        'KEYFILE="-----BEGIN KEY-----\nSECRET6=\nabcSECRET7==\n-----END KEY-----"\nAFTER=1\nPORT=SECRET8\nNODE_ENV=production\nDATABASE_URL=two\nMIIEvQSECRETx9=\n',
    });
    assert.deepEqual(r.envNames, [
      { name: "DATABASE_URL", buildTime: false },
      { name: "API_KEY", buildTime: false },
      { name: "VITE_A", buildTime: true },
      { name: "NEXT_PUBLIC_B", buildTime: true },
      { name: "PUBLIC_C", buildTime: true },
      { name: "KEYFILE", buildTime: false },
      { name: "AFTER", buildTime: false },
    ]);
    assert.doesNotMatch(JSON.stringify(r), /SECRET/);
  });

  it("an existing deploy.json wins over the guess; a broken one is reported, not thrown", () => {
    const repo = STARTERS["Express (express-generator)"].repo;
    const own = { name: "shop", type: "node", domains: ["shop.example.com"], node: "22", build: "make", package: ["app.js"], port: 4123, start: ["node", "app.js"] };
    const r = run({ ...repo, "deploy.json": json(own), ".github/workflows/deploy.yml": "uses: dodi345/shiplite/.github/workflows/deploy.yml@v0\n" });
    assert.deepEqual(r.existing, { deployJson: own, deployJsonProblems: [], workflow: true });
    assert.deepEqual(r.manifest, { type: "node", node: "22", build: "make", package: ["app.js"], start: ["node", "app.js"] });
    assert.equal(r.reason, "deploy.json yang sudah ada");
    assert.equal(r.language, "node");
    assert.equal(r.framework, "express");
    assert.deepEqual(r.warnings, []);

    const invalid = run({ ...repo, "deploy.json": json({ ...own, port: 1, unknown: true }) });
    assert.equal(invalid.existing.deployJsonProblems.length, 2);
    assert.equal(invalid.manifest.build, "make");

    for (const broken of ["{", "[]", "null", '"x"']) {
      const b = run({ ...repo, "deploy.json": broken });
      assert.equal(b.existing.deployJson, null);
      assert.equal(b.existing.deployJsonProblems.length, 1);
      assert.equal(b.manifest.type, "node", "the guess is still given");
    }
    const big = run({ ...repo, "deploy.json": 300 * 1024 });
    assert.match(big.existing.deployJsonProblems[0], /256 KB/);
  });

  it("language of an existing deploy.json: go, rust, bun and other programs", () => {
    const language = (/** @type {object} */ m) => run({ "deploy.json": json({ name: "aa", type: "binary", domains: [], package: ["a"], port: 4000, start: ["./a"], ...m }) }).language;
    assert.deepEqual([language({ go: "1.27" }), language({ rust: "1.90" }), language({ bun: "1.5" }), language({}), language({ type: "bogus" })], ["go", "rust", "bun", "other", "other"]);
  });

  it("a deploy.yml workflow that is not from Shiplite raises a warning", () => {
    const r = run({ "index.html": 1, ".github/workflows/deploy.yml": "name: Deploy ke Vercel\n" });
    assert.equal(r.existing.workflow, true);
    assert.deepEqual(codes(r), ["workflow-other"]);
  });
});

describe("detect: unsupported and unknown", () => {
  it("Java, .NET, Ruby, Elixir and Dockerfile-only: 'other' with the name of what was found", () => {
    /** @type {[Record<string, number>, RegExp][]} */
    const cases = [
      [{ "pom.xml": 1 }, /Java/],
      [{ "build.gradle.kts": 1, "package.json": 1 }, /Java/],
      [{ "src/Api/Api.csproj": 1 }, /\.NET/],
      [{ Gemfile: 1, "app/a.rb": 1 }, /Ruby/],
      [{ "mix.exs": 1 }, /Elixir/],
      [{ Dockerfile: 1, "x.zig": 1 }, /Dockerfile/],
    ];
    for (const [repo, name] of cases) {
      const r = run(repo);
      assert.equal(r.language, "other");
      assert.equal(r.framework, null);
      assert.deepEqual(codes(r), ["language-unsupported"]);
      assert.match(r.warnings[0].text, name);
      assert.match(r.warnings[0].text, /belum didukung/);
    }
  });

  it("app only in a subfolder: warning that monorepos are not supported yet", () => {
    const r = run({ "apps/web/package.json": 1, "apps/api/go.mod": 1, "package.json": json({ private: true, workspaces: ["apps/*"] }) });
    assert.ok(codes(r).includes("monorepo"));
    assert.match(text(r, "monorepo"), /apps\/(web|api)/);
    assert.ok(codes(run({ "backend/requirements.txt": 1, "README.md": 1 })).includes("monorepo"));
  });

  it("package.json without a framework: Node, start is requested", () => {
    const r = run({ "package.json": json({ scripts: { start: "react-router-serve ./build/server/index.js", build: "react-router build" }, dependencies: { react: "19" }, devDependencies: { vite: "8" } }), "package-lock.json": 1 });
    assert.equal(r.language, "node");
    assert.equal(r.framework, null);
    assert.deepEqual(codes(r), ["start-needed"]);
  });

  it("broken package.json, empty repository, control characters in names: 'other', no error", () => {
    const broken = run({ "package.json": "{ broken" });
    assert.equal(broken.language, "other");
    assert.deepEqual(codes(broken), ["package-json-invalid"]);
    const big = run({ "package.json": 10 * 1024 * 1024 });
    assert.equal(big.language, "other");
    assert.deepEqual(codes(big), ["package-json-invalid"]);
    const empty = run({});
    assert.equal(empty.language, "other");
    assert.deepEqual(codes(empty), ["empty-repository"]);
    const odd = run({ "a\u0000b\u001b[31m/package.json": 1, "\n": 1, "..//x": 1 });
    assert.equal(odd.language, "other");
    // biome-ignore lint/suspicious/noControlCharactersInRegex: exactly what this looks for
    assert.doesNotMatch(JSON.stringify(odd), /\\u00|\\n|[\x00-\x1f]/);
  });
});

describe("detect: hostile input", () => {
  /**
   * Normally well under 200 ms. The ceiling is 2 seconds to stay stable on a busy machine; anything quadratic in
   * 100,000 files or 256 KB still goes far beyond it.
   * @param {string} label @param {() => unknown} fn
   */
  function fast(label, fn) {
    const start = performance.now();
    fn();
    const ms = performance.now() - start;
    assert.ok(ms < 2000, `${label}: ${Math.round(ms)} ms`);
  }

  it("100,000 files finish quickly, also with long names", () => {
    for (const name of [(/** @type {number} */ i) => `src/dir${i % 500}/file${i}.ts`, (/** @type {number} */ i) => `top${i}`, (/** @type {number} */ i) => `cmd/x${i}/main.go`, (/** @type {number} */ i) => `${"a/".repeat(100)}${i}`]) {
      const tree = Array.from({ length: 100_000 }, (_, i) => ({ path: name(i), size: 10 }));
      tree.push({ path: "go.mod", size: 10 }, { path: "index.html", size: 10 });
      fast("filesToRead + detect", () => {
        const wanted = filesToRead(tree);
        assert.ok(wanted.length <= 20);
        return detect({ tree, files: { "go.mod": "module a\n" }, catalog: CATALOG });
      });
    }
  });

  it("256 KB files made to slow patterns down finish quickly", () => {
    const N = 256 * 1024;
    const fills = ["a", " ", "=", "\"", "'", "/", "[", "(", "\n", "9", "a=", "\"'", "PORT", "port:", "1.", "||", "a\n", "dependencies = [\n"].map((s) => s.repeat(Math.floor(N / s.length)));
    const names = ["package.json", "deploy.json", "composer.json", "requirements.txt", "pyproject.toml", "go.mod", "Cargo.toml", ".env.example", ".nvmrc", "next.config.js", "vite.config.ts", "app.py", "main.go", "src/main.rs", "server.js", "manage.py", "web/settings.py", "web/wsgi.py"];
    for (const fill of fills) {
      const files = Object.fromEntries(names.map((name) => [name, fill]));
      for (const drop of [[], ["package.json"], ["package.json", "composer.json", "manage.py"]]) {
        const some = Object.fromEntries(Object.entries(files).filter(([name]) => !drop.includes(name)));
        fast(JSON.stringify(fill.slice(0, 8)), () => detect({ tree: Object.keys(some).map((path) => ({ path, size: N })), files: some, catalog: CATALOG }));
      }
    }
    const long = "/".repeat(N - 200);
    for (const pkg of [{ scripts: { start: `node ${long}a` } }, { scripts: { start: "node ".repeat(50_000) } }, { engines: { node: ">=".repeat(100_000) } }, { packageManager: long, main: long }]) {
      fast("package.json", () => run({ "package.json": JSON.stringify({ dependencies: { express: "5" }, ...pkg }) }));
    }
    fast("deploy.json", () => run({ "deploy.json": JSON.stringify({ type: "static", package: [`${long}a`], root: `${long}a` }) }));
  });

  it("values that cannot be turned into text, and deep nesting, never throw and always serialise", () => {
    const deep = (/** @type {number} */ n) => "[".repeat(n) + "]".repeat(n);
    const express = '"dependencies":{"express":"5"}';
    for (const value of ['{"toString":1,"valueOf":1}', deep(60_000), "5", "null"]) {
      for (const field of ["packageManager", "main", "engines", "scripts", "optionalDependencies"]) {
        const r = run({ "package.json": `{${express},"${field}":${value}}`, "yarn.lock": 1 });
        assert.equal(r.framework, "express", field);
        JSON.stringify(r);
      }
      for (const field of ["type", "name", "package", "domains", "start", "workers", "redirects", "unknown"]) {
        const r = run({ "deploy.json": `{"${field}":${value}}` });
        assert.ok(r.existing.deployJsonProblems.length > 0, field);
        JSON.stringify(r);
      }
    }
    for (const n of [51, 10_000]) {
      const r = run({ "deploy.json": `{"type":"node","package":${deep(n)}}` });
      assert.equal(r.existing.deployJson, null);
      assert.match(r.existing.deployJsonProblems[0], /50/);
    }
    assert.notEqual(run({ "deploy.json": `{"type":"node","package":${deep(40)}}` }).existing.deployJson, null);
  });

  it("parseManifest strips trailing slashes in linear time and still accepts them", () => {
    const manifest = (/** @type {string} */ path) => ({ name: "example", type: "static", domains: ["app.example.com"], package: [path] });
    assert.deepEqual(parseManifest(manifest("dist///")).package, ["dist"]);
    fast("parseManifest", () => assert.throws(() => parseManifest(manifest(`${"/".repeat(250_000)}a`))));
    fast("parseManifest", () => assert.throws(() => parseManifest(manifest("/".repeat(250_000)))));
  });

  it("__proto__ keys and wrong types change nothing", () => {
    const text = '{"__proto__":{"dependencies":{"next":"1"},"polluted":1},"scripts":[1],"dependencies":{"__proto__":{"astro":"1"},"constructor":"x"},"engines":"x","main":{}}';
    const r = run({ "package.json": text, "composer.json": '{"require":[]}', "deploy.json": '{"__proto__":{"type":"node"},"type":"static"}' });
    assert.equal(/** @type {any} */ ({}).polluted, undefined);
    assert.equal(r.framework, null);
    assert.ok(r.existing.deployJsonProblems.length > 0);
    assert.equal(Object.getPrototypeOf(r.manifest), Object.prototype);
    for (const value of ["null", "1", "[]", '{"dependencies":null,"scripts":null}', '{"scripts":{"start":5,"build":{}}}']) run({ "package.json": value, "composer.json": value });
  });

  it("names from the repository cannot inject commands into build or start", () => {
    const evil = ["$(x)", "a;b", "a b", "`x`", "a&&b", "-o", "..", "a|b", "'x'"];
    for (const name of evil) {
      for (const r of [
        run({ "go.mod": `module a/${name}\ngo 1.27\n`, "main.go": 1 }),
        run({ "go.mod": "module a\n", [`cmd/${name}/main.go`]: 1 }),
        run({ "Cargo.toml": `[package]\nname = "${name}"\n`, "src/main.rs": 1 }),
        run({ "package.json": json({ dependencies: { vite: "8", react: "19" } }), "index.html": 1, "vite.config.js": `outDir: "${name}",\n` }),
        run({ "manage.py": 1, [`${name}/wsgi.py`]: 1, [`${name}/settings.py`]: `STATIC_ROOT = BASE_DIR / "${name}"\n`, "requirements.txt": "django\nwhitenoise\n" }),
        run({ [name]: 1, "index.php": 1 }),
      ]) {
        const build = String(r.manifest.build ?? "").replaceAll(" && ", " ");
        assert.doesNotMatch(build, /[$;`|&]|\.\.|'x'| a b| -o -o/, `${name}: ${build}`);
        for (const p of r.manifest.package ?? []) assert.match(p, /^[A-Za-z0-9._@][A-Za-z0-9._@+/-]*$/);
      }
    }
  });
});

describe("filesToRead", () => {
  it("at most 20 files, each ≤ 256 KB, root files first", () => {
    /** @type {{ path: string, size: number }[]} */
    const tree = [{ path: "src/main.rs", size: 1 }, { path: "package.json", size: 256 * 1024 + 1 }, { path: "deploy.json", size: 256 * 1024 }, { path: "go.mod", size: 1 }];
    for (const base of ["next", "astro", "vite", "svelte"]) for (const ext of ["ts", "js", "mjs", "cjs"]) tree.push({ path: `${base}.config.${ext}`, size: 1 });
    for (let i = 0; i < 50; i++) tree.push({ path: `cmd/x${i}/main.go`, size: 1 }, { path: `p${i}/settings.py`, size: 1 });
    const wanted = filesToRead(tree);
    assert.equal(wanted.length, 20);
    assert.ok(wanted.includes("deploy.json") && wanted.includes("go.mod") && !wanted.includes("package.json"));
    const depth = wanted.map((p) => (p.includes("/") ? 1 : 0));
    assert.deepEqual(depth, [...depth].sort());
  });

  it("real secret files are never requested", () => {
    assert.deepEqual(filesToRead([".env", ".env.production", "id_rsa", "node_modules/a/package.json"].map((path) => ({ path, size: 1 }))), []);
  });

  it("malformed file list entries are skipped", () => {
    const tree = /** @type {any} */ ([null, {}, { path: 1, size: 1 }, { path: "go.mod" }, { path: "go.mod", size: 5 }]);
    assert.deepEqual(filesToRead(tree), ["go.mod"]);
  });
});
