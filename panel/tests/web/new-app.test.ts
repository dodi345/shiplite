import { readdirSync, readFileSync } from "node:fs";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { callerWorkflow } from "../../../engine/lib/app-admin.js";
import { detect, filesToRead } from "../../../engine/lib/detect.js";
import { ManifestError, parseManifest } from "../../../engine/lib/manifest.js";
import type { Inspection, JobView, RepoRef } from "../../web/src/api";
import { githubBlocked, githubReady, rateLimited } from "../../web/src/lib/github-problem";
import {
  appOfFile,
  belongsElsewhere,
  blockedBy,
  linkCommand,
  memoryWarning,
  placeWarnings,
  versionUnchosen,
} from "../../web/src/lib/inspection";
import {
  type AppForm,
  buildManifest,
  defaultsFor,
  domainsOf,
  fileProblem,
  formFrom,
  ownSettings,
  suggestName,
  workflowFor,
} from "../../web/src/lib/manifest";
import {
  followsSetup,
  latestSetup,
  type Situation,
  secretsRefusal,
  setupPlan,
  setupSteps,
  stagesOf,
  waitedMs,
} from "../../web/src/lib/repo-setup";
import {
  chosenMode,
  dnsAfterRetry,
  notStored,
  unsavedModes,
} from "../../web/src/pages/new-app/dns-choice";
import {
  draftOfRepo,
  endDraft,
  readDraft,
  resumeStep,
  saveForm,
  saveSent,
  saveStep,
  setupPath,
  startDraft,
  waitingSince,
} from "../../web/src/pages/new-app/draft";
import type { Language } from "../../web/src/ui/logos";

const CATALOG = { node: ["22", "24"], php: ["8.6"], python: ["3.12", "3.13"], go: [] };
const json = (value: unknown) => JSON.stringify(value, null, 2);

/** What the panel receives for a repository with these files: the engine's own detection, not a copy of it. */
function inspect(repo: Record<string, string>, fullName = "contoh/Toko_Online"): Inspection {
  const tree = Object.entries(repo).map(([path, text]) => ({ path, size: text.length }));
  const files: Record<string, string> = {};
  for (const path of filesToRead(tree)) if (repo[path] !== undefined) files[path] = repo[path];
  const found = detect({ tree, files, catalog: CATALOG });
  const several = { apps: [], more: [], servedBy: null, files: [] };
  return {
    ...found,
    ...several,
    repo: { id: 7, fullName },
    branch: "main",
    commit: "a".repeat(40),
  };
}

const npm = (extra: object) => json({ scripts: { build: "x build" }, ...extra });
const REPOS: Record<string, { repo: Record<string, string>; language: Language }> = {
  next: {
    language: "node",
    repo: {
      "package.json": npm({ dependencies: { next: "16.0.0" } }),
      "package-lock.json": "{}",
      "next.config.ts": 'const c = {\n  output: "standalone",\n};\n',
      "app/page.tsx": "x",
      "public/a.svg": "x",
    },
  },
  astro: {
    language: "static",
    repo: {
      "package.json": npm({ dependencies: { astro: "^7.0.0" } }),
      "package-lock.json": "{}",
      "src/pages/404.astro": "x",
    },
  },
  html: { language: "static", repo: { "index.html": "x", "css/a.css": "x" } },
  laravel: {
    language: "php",
    repo: {
      "composer.json": json({ require: { php: "^8.3", "laravel/framework": "^13.0" } }),
      "package.json": npm({ devDependencies: { vite: "^8.0.0" } }),
      artisan: "x",
      "app/a.php": "x",
      "bootstrap/app.php": "x",
      "public/index.php": "x",
      "storage/logs/.gitignore": "x",
      ".env.example": "APP_NAME=Laravel\nAPP_KEY=\nVITE_APP_NAME=x\n",
    },
  },
  django: {
    language: "python",
    repo: {
      "manage.py": "os.environ.setdefault('DJANGO_SETTINGS_MODULE', 'mysite.settings')\n",
      "mysite/settings.py": "ALLOWED_HOSTS = []\n",
      "mysite/wsgi.py": "application = 1\n",
      "requirements.txt": "Django==6.1\n",
    },
  },
  go: {
    language: "go",
    repo: { "go.mod": "module example.com/shop\n\ngo 1.27\n", "main.go": "package main\n" },
  },
  rust: {
    language: "rust",
    repo: {
      "Cargo.toml": '[package]\nname = "shop"\nversion = "0.1.0"\n',
      "Cargo.lock": "x",
      "src/main.rs": "fn main() {}\n",
    },
  },
  bun: {
    language: "bun",
    repo: {
      "package.json": json({
        dependencies: { hono: "^5.0.0" },
        devDependencies: { "@types/bun": "1" },
      }),
      "bun.lock": "x",
      "src/index.ts": "export default app\n",
    },
  },
  other: { language: "other", repo: { "main.zig": "x" } },
};
const filled = (form: AppForm, extra: Partial<AppForm> = {}): AppForm => ({
  ...form,
  name: "toko",
  domain: "toko.example.com",
  port: form.type === "static" ? null : 4711,
  ...extra,
});
const problemsOf = (manifest: unknown): string[] => {
  try {
    parseManifest(manifest);
    return [];
  } catch (error) {
    if (error instanceof ManifestError) return error.problems;
    throw error;
  }
};

describe("formFrom", () => {
  for (const [name, { repo, language }] of Object.entries(REPOS))
    it(`${name}: unchanged, deploy.json equals the engine's proposal plus name, domains and port`, () => {
      const found = inspect(repo);
      const form = formFrom(found);
      expect(form).toMatchObject({ language, type: found.manifest.type, name: "toko-online" });
      const proposal = JSON.parse(JSON.stringify(found.manifest).replaceAll("{port}", "4711"));
      const manifest = buildManifest(filled(form));
      expect(manifest).toEqual({
        ...proposal,
        name: "toko",
        domains: ["toko.example.com"],
        ...(form.type === "static" ? {} : { port: 4711 }),
      });
      if (language !== "other") expect(problemsOf(manifest)).toEqual([]);
    });

  it("a changed field changes only that field; fields the form does not know are kept", () => {
    const form = formFrom(inspect(REPOS.laravel?.repo ?? {}));
    const plain = buildManifest(filled(form));
    expect(plain).toMatchObject({ node: "24", required_env: ["APP_KEY"] });
    expect(buildManifest(filled(form, { memory: "512M" }))).toEqual({ ...plain, memory: "512M" });
    expect(buildManifest(filled(form, { build: "" }))).not.toHaveProperty("build");
    const command = buildManifest(filled(form, { start: "php server.php" }));
    expect(command.start).toEqual(["php", "server.php"]);
    expect(command).not.toHaveProperty("root");
  });

  it("other language: package and start are left for the user", () => {
    const form = formFrom(inspect(REPOS.other?.repo ?? {}));
    expect(form).toMatchObject({ type: "binary", package: [], start: "" });
    const manifest = buildManifest(filled(form, { package: ["server"], start: "./server" }));
    expect(problemsOf(manifest)).toEqual([]);
  });

  it("backup of single files survives a change of the shared folders", () => {
    const found = inspect({ "main.zig": "x" });
    const base = { type: "binary", go: "1.27", package: ["a"], start: ["./a"] };
    const manifest = { ...base, shared: ["data", "cache"], backup: ["data/app.db"] };
    const form = formFrom({ ...found, language: "go", manifest });
    expect(form.backup).toBe(true);
    expect(buildManifest(filled(form)).backup).toEqual(["data/app.db"]);
    const changed = filled(form, { shared: ["data", "uploads"] });
    expect(buildManifest(changed).backup).toEqual(["data/app.db", "uploads"]);
    expect(buildManifest(filled(form, { backup: false }))).not.toHaveProperty("backup");
  });

  it("existing deploy.json: name, domains and port come from it and the file is used as it is", () => {
    const own = {
      name: "kasir",
      type: "node",
      node: "24",
      domains: ["kasir.example.com", "www.example.com"],
      package: ["dist"],
      start: ["node", "dist/a.js"],
      port: 4822,
      workers: { jobs: { start: ["node", "dist/jobs.js"] } },
    };
    const form = formFrom(inspect({ "deploy.json": json(own) }));
    expect(form).toMatchObject({ locked: true, name: "kasir", domain: "kasir.example.com" });
    expect(form.port).toBe(4822);
    expect(buildManifest(form)).toEqual(own);
    // A panel bug elsewhere must not produce a file that differs from the repository.
    expect(buildManifest({ ...form, name: "lain", port: 1 })).toEqual(own);
    expect(formFrom(inspect(REPOS.go?.repo ?? {})).locked).toBe(false);
  });

  it("the name is made from the repository, and avoids the names in use", () => {
    expect(suggestName("contoh/Toko_Online", [])).toBe("toko-online");
    expect(suggestName("contoh/toko", ["toko", "toko-2"])).toBe("toko-3");
    expect(suggestName("contoh/2026.site", [])).toBe("app-2026-site");
    expect(suggestName("contoh/panel", [])).toBe("panel-2");
    expect(suggestName("contoh/new", [])).toBe("new-2");
    const long = suggestName(`contoh/${"a".repeat(60)}`, ["a".repeat(31)]);
    expect(long).toMatch(/^[a-z][a-z0-9-]{1,30}$/);
    expect(long).not.toBe("a".repeat(31));
    expect(suggestName("contoh/---", [])).toBe("app");
  });
});

it("every language of the manual form is accepted by the engine", () => {
  for (const language of ["node", "php", "python", "go", "rust", "bun", "static"] as const) {
    const form = filled({ ...defaultsFor(language), name: "", domain: "" });
    expect(problemsOf(buildManifest(form)), language).toEqual([]);
  }
  expect(defaultsFor("other")).toMatchObject({ type: "binary", start: "", package: [] });
});

/** The code of the engine's detection: detect.js and the detect-*.js files beside it. */
const engineLib = new URL("../../../engine/lib/", import.meta.url);
const detectSource = readdirSync(engineLib)
  .filter((name) => /^detect(?:-[a-z-]+)?\.js$/.test(name))
  .map((name) => readFileSync(new URL(name, engineLib), "utf8"))
  .join("\n");

describe("warnings", () => {
  it("what must be done before the app works comes first, then advice; unknown codes stay readable", () => {
    const placed = placeWarnings([
      { code: "bun-size", text: "Besar." },
      { code: "from-a-newer-engine", text: "Teks baru." },
      { code: "workflow-other", text: "Workflow lain." },
      { code: "start-needed", text: "Isi." },
    ]);
    expect(placed.map(({ code }) => code)).toEqual([
      "workflow-other",
      "start-needed",
      "bun-size",
      "from-a-newer-engine",
    ]);
    expect(placed.map(({ action }) => action)).toEqual([true, true, false, false]);
    expect(placed[3]).toMatchObject({ field: null, text: "Teks baru." });
    expect(placed[1]?.field).toBe("start");
  });

  it("the codes that must stand out exist in the engine and do so", () => {
    for (const code of [
      "start-needed",
      "laravel-key",
      "workflow-other",
      "port-fixed",
      "entry-missing",
    ]) {
      expect(detectSource, code).toContain(`"${code}"`);
      expect(placeWarnings([{ code, text: "" }])[0]?.action, code).toBe(true);
    }
    for (const code of ["next-standalone", "bun-size"])
      expect(placeWarnings([{ code, text: "" }])[0]?.action, code).toBe(false);
  });

  it("blocked: empty repository, and a deploy.json that the setup would refuse", () => {
    const go = inspect(REPOS.go?.repo ?? {});
    expect(blockedBy(go)).toBeNull();
    expect(blockedBy({ ...go, commit: null })).toBe("empty");
    expect(blockedBy(inspect({ "deploy.json": "{" }))).toBe("manifest");
    expect(blockedBy(inspect({ "deploy.json": json({ name: "x" }) }))).toBe("manifest");
  });

  it("memory limits above the RAM of the server raise a warning", () => {
    const apps = [
      { name: "a", memoryLimit: "1G" },
      { name: "b", memoryLimit: null },
      { name: "toko", memoryLimit: "1G" },
    ];
    const total = 2 * 1024 ** 3;
    expect(memoryWarning({ name: "toko", memory: "1G" }, apps, total)).toBeNull();
    expect(memoryWarning({ name: "toko", memory: "1100M" }, apps, total)).toContain("2,1 GB");
    expect(memoryWarning({ name: "baru", memory: "" }, apps, total)).toBeNull();
    expect(memoryWarning({ name: "toko", memory: "3G" }, apps, 0)).toBeNull();
  });
});

describe("warnings about the PHP version", () => {
  const catalog = { ...CATALOG, php: ["8.3", "8.4", "8.5", "8.6"] };
  const placedFor = (composer: object, lock: object[] = [], files: Record<string, string> = {}) => {
    const repo = {
      "composer.json": json(composer),
      "composer.lock": json({ packages: lock }),
      "public/index.php": "<?php",
      ...files,
    };
    const tree = Object.entries(repo).map(([path, text]) => ({ path, size: text.length }));
    const found = detect({ tree, files: repo, catalog });
    return { found, placed: placeWarnings(found.warnings) };
  };
  const of = (placed: ReturnType<typeof placeWarnings>, code: string) =>
    placed.find((item) => item.code === code);

  it("places each one at the version input, above the form, or in the advice", () => {
    for (const [code, field, action] of [
      ["php-limited", "version", false],
      ["php-none", "version", true],
      ["php-extension", "version", false],
      ["php-frankenphp", null, true],
      ["laravel-eol", null, false],
    ] as const) {
      expect(detectSource, code).toContain(`warn("${code}"`);
      expect(placeWarnings([{ code, text: "isi" }]), code).toEqual([
        { code, text: "isi", field, action },
      ]);
    }
  });

  it("places the warnings about any other PHP project, and the folders of every language", () => {
    for (const [code, field, action] of [
      ["php-old-code", null, true],
      ["php-protected-folder", null, true],
      ["php-public-files", null, true],
      ["php-public-root", "package", false],
      ["php-htaccess", null, false],
      ["php-version-unknown", "version", false],
      ["writable-folder", "shared", false],
      ["composer-lock", "build", false],
      ["composer-lock-broken", "build", true],
      ["composer-scripts", "build", true],
      ["cakephp-env", "env", true],
      ["cakephp-home", null, false],
      ["cakephp-host", null, true],
      ["yii-dev-mode", null, true],
      ["yii-cookie-key", null, true],
      ["codeigniter-env", "env", false],
      ["laravel-log", "env", false],
    ] as const) {
      expect(detectSource, code).toContain(`warn("${code}"`);
      expect(placeWarnings([{ code, text: "isi" }]), code).toEqual([
        { code, text: "isi", field, action },
      ]);
    }
  });

  it("a proposed PHP version is advice, not a choice that must be made", () => {
    const { placed } = placedFor({ require: {} });
    expect(of(placed, "php-version-unknown")?.text).toContain("hanya usulan");
    expect(versionUnchosen(placed, { locked: false, chosen: false })).toBe(false);
  });

  it("keeps the advice of a Laravel 10 application quiet, with the engine's own texts", () => {
    const { found, placed } = placedFor(
      { require: { "laravel/framework": "^10.0" } },
      [{ name: "laravel/framework", version: "v10.48.0", require: { php: "^8.1" } }],
      { artisan: "x" },
    );
    expect(found.manifest.php).toBe("8.3");
    expect(of(placed, "php-limited")).toMatchObject({ field: "version", action: false });
    expect(of(placed, "laravel-eol")).toMatchObject({ field: null, action: false });
    for (const item of placed) expect(item.text).not.toContain(item.code);
  });

  it("asks for a choice when no server version fits", () => {
    const { placed } = placedFor({ require: { "contoh/pustaka": "^2.1" } }, [
      { name: "contoh/pustaka", version: "2.1.0", require: { php: "<=8.2" } },
    ]);
    expect(of(placed, "php-none")).toMatchObject({ field: "version", action: true });
    expect(versionUnchosen(placed, { locked: false, chosen: false })).toBe(true);
    // Also the proposed version counts once the user has picked it.
    expect(versionUnchosen(placed, { locked: false, chosen: true })).toBe(false);
    // The file in the repository decides: nothing can be chosen here.
    expect(versionUnchosen(placed, { locked: true, chosen: false })).toBe(false);
  });

  it("does not ask for a choice for advice", () => {
    const placed = placeWarnings([{ code: "php-limited", text: "" }]);
    expect(versionUnchosen(placed, { locked: false, chosen: false })).toBe(false);
  });
});

describe("setup job", () => {
  const source = readFileSync(
    new URL("../../../engine/lib/github-setup.js", import.meta.url),
    "utf8",
  );
  const LINKED = "✓ Repositori contoh/toko dapat dibuka dan terhubung dengan aplikasi ini\n";
  const SECRETS = "✓ Secret tersimpan: DEPLOY_SSH_KEY, DEPLOY_HOST\n";
  const PULL = "✓ Pull request: https://github.com/contoh/toko/pull/3\n";
  const states = (log: string, status: JobView["status"]) =>
    setupSteps(log, status).steps.map(({ state }) => state);

  it("the recognised lines are the ones the engine writes", () => {
    expect(source).toContain("} dapat dibuka dan terhubung dengan aplikasi ini");
    expect(source).toContain("✓ Secret tersimpan: ");
    expect(source).toContain("✓ Pull request: ");
    expect(source).toContain("sudah ada, jadi tidak ada pull request");
    expect(source).toContain("sudah memiliki secret");
    expect(source).toContain("sudo shiplite github-link");
  });

  it("steps follow the log; a failure marks the step where it stopped", () => {
    expect(states("", "running")).toEqual(["now", "todo", "todo"]);
    expect(states(LINKED, "running")).toEqual(["done", "now", "todo"]);
    expect(states(LINKED + SECRETS, "failed")).toEqual(["done", "done", "failed"]);
    expect(states(LINKED + SECRETS + PULL, "ok")).toEqual(["done", "done", "done"]);
    expect(states("", "failed")).toEqual(["failed", "todo", "todo"]);
    // The log could not be read, but the job is known to have succeeded.
    expect(states("", "ok")).toEqual(["done", "done", "done"]);
  });

  it("notes of the engine are kept, without its marks", () => {
    const log = `${LINKED}${SECRETS}! Secret DEPLOY_PORT sudah ada dan tidak diubah.\n✓ deploy.json dan .github/workflows/deploy.yml sudah ada, jadi tidak ada pull request. Lakukan push.\n`;
    expect(setupSteps(log, "ok")).toMatchObject({
      notes: ["Secret DEPLOY_PORT sudah ada dan tidak diubah."],
      withoutPull: true,
    });
  });

  it("a refusal because of present secrets gives the command to run", () => {
    // The text as the engine writes it, with the values filled in.
    const command = /const linkCommand = .*? => `(.*)`;/.exec(source)?.[1];
    const reason =
      /DeployError\(`(repositori \$\{repo\.fullName\} sudah memiliki secret .*)`\);/.exec(
        source,
      )?.[1];
    const text = `${reason}`
      .replace(/\$\{linkCommand\(app, repo, separate\)\}/, () => `${command}`)
      .replace(/\$\{separate \? " --separate" : ""\}/, "")
      .replace(/\$\{theirs\.join\(", "\)\}/, "DEPLOY_HOST, DEPLOY_SSH_KEY")
      .replaceAll(/\$\{repo\.fullName\}/g, "contoh/toko")
      .replaceAll(/\$\{app\}/g, "toko")
      .replaceAll("\\n", "\n");
    expect(text).toMatch(/^repositori contoh\/toko .*: sudo shiplite [^\n]*\nSetelah itu, [^$]*$/);
    expect(secretsRefusal(text)).toEqual({
      secrets: "DEPLOY_HOST, DEPLOY_SSH_KEY",
      command: "sudo shiplite github-link toko contoh/toko",
    });
    // The app has files of its own beside other apps: without the word, the command would link it wrongly.
    expect(command).toMatch(/\$\{separate \? " --separate" : ""\}\\n/);
    expect(secretsRefusal(text.replace("contoh/toko\n", "contoh/toko --separate\n"))?.command).toBe(
      "sudo shiplite github-link toko contoh/toko --separate",
    );
    expect(secretsRefusal("GitHub tidak menjawab")).toBeNull();
    expect(secretsRefusal(null)).toBeNull();
  });

  it("the latest setup of this app, unless the app was removed after it", () => {
    const job = (id: string, type: string, target: string, status = "ok") =>
      ({ id, type, target, status, startedAt: `2026-12-22T0${id}:00:00.000Z` }) as JobView;
    const jobs = [
      job("1", "github-setup", "toko", "failed"),
      job("3", "github-setup", "toko"),
      job("2", "github-setup", "kasir"),
    ];
    expect(latestSetup(jobs, "toko")?.id).toBe("3");
    expect(latestSetup([...jobs, job("4", "app-remove", "toko")], "toko")).toBeNull();
    expect(latestSetup([], "toko")).toBeNull();
  });
});

describe("what to do after a setup", () => {
  const proposal = inspect(REPOS.go?.repo ?? {});
  const file = { name: "toko", type: "static" };
  const merged = {
    ...proposal,
    existing: { deployJson: file, deployJsonProblems: [], workflow: true },
  };
  const done = { id: "j1", status: "ok" } as JobView;
  const sent = { job: "j1", manifest: "A" };
  const usual = { job: done, sent, manifest: "A", pull: "open" as const, inspection: proposal };

  it("the first time, and after a failure", () => {
    expect(setupPlan({ ...usual, job: null, sent: null, pull: null })).toBe("create");
    expect(setupPlan({ ...usual, job: { ...done, status: "failed" } })).toBe("retry");
    // Both files are there already: only the secrets are missing.
    expect(setupPlan({ ...usual, job: null, sent: null, pull: null, inspection: merged })).toBe(
      "secrets",
    );
  });

  it("settings changed after the setup are not in the pull request", () => {
    expect(setupPlan(usual)).toBe("ready");
    expect(setupPlan({ ...usual, manifest: "B" })).toBe("update");
    // Sent by another browser, or by a later setup than the one remembered here.
    expect(setupPlan({ ...usual, sent: null })).toBe("unknown");
    expect(setupPlan({ ...usual, sent: { ...sent, job: "j0" } })).toBe("unknown");
    expect(setupPlan({ ...usual, sent: { ...sent, job: "" } })).toBe("unknown");
    expect(setupPlan({ ...usual, job: null })).toBe("unknown");
  });

  it("a closed pull request needs a new one, whatever was sent", () => {
    expect(setupPlan({ ...usual, pull: "closed" })).toBe("reopen");
    expect(setupPlan({ ...usual, pull: "closed", manifest: "B" })).toBe("reopen");
  });

  it("files on the default branch are changed there", () => {
    expect(setupPlan({ ...usual, pull: "merged", manifest: "B", inspection: merged })).toBe(
      "merged",
    );
    const own = { ...merged, existing: { ...merged.existing, workflow: false } };
    expect(setupPlan({ ...usual, manifest: "B", inspection: own })).toBe("ready");
    // Merged, and deleted again since.
    expect(setupPlan({ ...usual, pull: "merged" })).toBe("create");
  });
});

describe("a repository of an app that is on the server already", () => {
  const apps = [
    { name: "kasir", repo: null },
    { name: "toko", repo: null },
  ];

  it("is recognised by the name in its deploy.json", () => {
    const file = {
      name: "toko",
      type: "static",
      root: "public",
      package: ["public"],
      domains: ["toko.example.com"],
    };
    const files = { "public/index.html": "x", "deploy.json": json(file) };
    const own = inspect(files);
    expect(own.existing.deployJsonProblems).toEqual([]);
    expect(appOfFile(own, apps)?.name).toBe("toko");
    expect(appOfFile(own, [{ name: "kasir", repo: null }])).toBeUndefined();
    // Without a file only the suggested name is the same, and that can be changed.
    expect(appOfFile(inspect(REPOS.go?.repo ?? {}, "contoh/toko"), apps)).toBeUndefined();
    expect(appOfFile(inspect({ ...files, "deploy.json": "{" }), apps)).toBeUndefined();
  });

  it("a copy, or another repository with the same name in its file, is not the one of the app", () => {
    const app = (from: string | undefined, bound: string | null = null) => ({
      repo: bound === null ? null : { id: 9, fullName: bound },
      current: from === undefined ? null : { release: "r", sha: "s", at: "t", repository: from },
      lastDeploy: null,
    });
    expect(belongsElsewhere(app("contoh/toko"), "contoh/salinan")).toBe("contoh/toko");
    expect(belongsElsewhere(app("Contoh/Toko"), "contoh/toko")).toBeNull();
    // Deployed by an engine that did not note it, or never deployed.
    expect(belongsElsewhere(app(undefined), "contoh/toko")).toBeNull();
    const failed = { release: "r", sha: "s", at: "t", result: "failed", repository: "contoh/lain" };
    expect(belongsElsewhere({ ...app(undefined), lastDeploy: failed }, "contoh/toko")).toBe(
      "contoh/lain",
    );
    // Connected with another repository: GitHub keeps the id when the name changes, so this is not a renamed one.
    expect(belongsElsewhere(app("contoh/toko", "contoh/pusat"), "contoh/toko")).toBe(
      "contoh/pusat",
    );
  });

  it("the command to connect it, never with something else in it", () => {
    expect(linkCommand("toko", "contoh/Toko.web_1")).toBe(
      "sudo shiplite github-link toko contoh/Toko.web_1",
    );
    for (const repo of [undefined, "", "toko", "a/b; rm -rf ~", "a/b\nc", "$(x)/b", "-a/b"])
      expect(linkCommand("toko", repo), String(repo)).toBe(
        "sudo shiplite github-link toko pemilik/repo",
      );
  });
});

it("deploy.yml is shown exactly as the engine writes it, for every name of a branch", () => {
  for (const branch of ["main", "rilis/v1", "it's", "a+b", "a!b", "[x]*?", "$&"])
    expect(workflowFor(branch), branch).toBe(callerWorkflow(branch));
});

describe("the deploy.json in the repository against what was filled in here", () => {
  const files = REPOS.go?.repo ?? {};
  const draft = {
    ...formFrom(inspect(files)),
    name: "toko",
    domain: "toko.example.com",
    port: 4500,
  };
  const sent = buildManifest(draft);
  /** The repository after the merge, read by the engine itself. */
  const repoWith = (file: object | string) =>
    inspect({ ...files, "deploy.json": typeof file === "string" ? file : json(file) });
  const reversed = Object.fromEntries(Object.entries(sent).reverse());
  const cases: [string, AppForm | null, Inspection | null, boolean][] = [
    ["the same", draft, repoWith(sent), false],
    ["the same, with other formatting", draft, repoWith(JSON.stringify(sent)), false],
    ["the same, with the fields in another order", draft, repoWith(reversed), false],
    ["changed here after the setup", { ...draft, memory: "512M" }, repoWith(sent), true],
    ["changed at GitHub after the merge", draft, repoWith({ ...sent, memory: "512M" }), true],
    ["another domain", draft, repoWith({ ...sent, domains: ["lain.example.com"] }), true],
    [
      "a field the form does not know",
      draft,
      repoWith({ ...sent, workers: { queue: { start: ["./queue"] } } }),
      true,
    ],
    ["a browser without a draft", null, repoWith(sent), false],
    ["no file on the default branch", draft, inspect(files), false],
    ["repository not read yet", draft, null, false],
    // The form only showed the file, so nothing was filled in here.
    [
      "file changed since the form showed it",
      formFrom(repoWith(sent)),
      repoWith({ ...sent, memory: "512M" }),
      false,
    ],
    // Nothing is deployed with it, and the page already says what to repair.
    ["a file that is refused", draft, repoWith({ ...sent, memory: 5 }), false],
  ];
  it.each(cases)("%s", (_, form, inspection, differs) => {
    expect(ownSettings(form, inspection)).toBe(differs ? form : null);
  });

  it("the order inside a list does count", () => {
    const listed = { ...draft, shared: ["data", "berkas"] };
    const file = { ...buildManifest(listed), shared: ["berkas", "data"] };
    expect(ownSettings(listed, repoWith(file))).toBe(listed);
  });
});

it("the wait for the build counts from the merge, and never from a wrong clock", () => {
  const at = (minutes: number) => new Date(Date.UTC(2026, 11, 22, 10, minutes)).toISOString();
  const MIN = 60_000;
  // Merged 10 minutes ago, and this browser has only just seen it; its own clock does not matter.
  expect(waitedMs({ mergedAt: at(0), now: at(10), seen: 5, clock: 5 })).toBe(10 * MIN);
  // An older engine, a clock behind GitHub, or an unreadable time: the browser's own time.
  expect(waitedMs({ mergedAt: null, now: at(10), seen: 0, clock: MIN })).toBe(MIN);
  expect(waitedMs({ mergedAt: at(10), now: at(0), seen: 0, clock: MIN })).toBe(MIN);
  expect(waitedMs({ mergedAt: "x", now: at(0), seen: 0, clock: MIN })).toBe(MIN);
  // The clock of the browser was set back.
  expect(waitedMs({ mergedAt: null, now: at(0), seen: 9 * MIN, clock: 0 })).toBe(0);
});

describe("progress", () => {
  const COMMIT = "a".repeat(40);
  const pull = (state: "open" | "merged" | "closed") => ({
    url: "https://github.com/a/b/pull/1",
    state,
    mergedAt: null,
  });
  const run = (status: "queued" | "running" | "ok" | "failed", step: string | null = null) => ({
    url: "https://github.com/a/b/actions/runs/1",
    status,
    step,
    commit: COMMIT,
    cancelled: false,
  });
  const failure = (sha = COMMIT) => ({ sha, error: "Port 4500 dipakai" });
  const usual: Situation = { running: false, failure: null, foreign: false, late: false };
  const states = (progress: Parameters<typeof stagesOf>[0], more: Partial<Situation> = {}) =>
    stagesOf(progress, { ...usual, ...more }).map(({ state }) => state);

  it("from the pull request to the running app", () => {
    expect(states({ pull: pull("open"), run: null })).toEqual(["now", "todo", "todo"]);
    expect(states({ pull: pull("closed"), run: null })).toEqual(["failed", "todo", "todo"]);
    expect(states({ pull: pull("merged"), run: null })).toEqual(["done", "now", "todo"]);
    expect(states({ pull: pull("merged"), run: run("running") })).toEqual(["done", "now", "todo"]);
    expect(states({ pull: pull("merged"), run: run("ok") })).toEqual(["done", "done", "now"]);
    expect(states({ pull: pull("merged"), run: run("ok") }, { running: true })).toEqual([
      "done",
      "done",
      "done",
    ]);
  });

  it("a failed build names the step; without a pull request the stage is left out", () => {
    const stages = stagesOf({ pull: pull("merged"), run: run("failed", "Build") }, usual);
    expect(stages[1]).toMatchObject({ state: "failed" });
    expect(stages[1]?.text).toContain("“Build”");
    expect(states({ pull: null, run: run("queued") })).toEqual(["now", "todo"]);
  });

  it("a deployment refused by the server is not a failed build", () => {
    const step = `Kirim ke server dan deploy ${COMMIT}`;
    const workflow = readFileSync(
      new URL("../../../.github/workflows/deploy.yml", import.meta.url),
      "utf8",
    );
    expect(workflow).toContain("name: Kirim ke server dan deploy");
    const refused = { pull: pull("merged"), run: run("failed", step) };
    const stages = stagesOf(refused, { ...usual, failure: failure() });
    expect(stages.map(({ state }) => state)).toEqual(["done", "done", "failed"]);
    expect(stages[2]?.text).toContain("Port 4500 dipakai");
    expect(stages[2]?.next).toBe("deployments");
    // Nothing reached the server's own list: the reason is only in the log at GitHub.
    const silent = stagesOf(refused, { ...usual, failure: failure("b".repeat(40)) });
    expect(silent[2]).toMatchObject({ state: "failed", next: "run" });
    expect(silent[2]?.text).not.toContain("Port 4500");
    // The same commit failed at the server before, and now in the build.
    expect(
      states({ pull: pull("merged"), run: run("failed", "Build") }, { failure: failure() }),
    ).toEqual(["done", "failed", "todo"]);
  });

  it("an old failure of the server is not shown beside a newer run", () => {
    for (const status of ["queued", "running"] as const)
      expect(states({ pull: pull("merged"), run: run(status) }, { failure: failure() })).toEqual([
        "done",
        "now",
        "todo",
      ]);
    expect(states({ pull: pull("open"), run: null }, { failure: failure() })).toEqual([
      "now",
      "todo",
      "todo",
    ]);
    expect(states({ pull: pull("merged"), run: null }, { failure: failure() })).toEqual([
      "done",
      "done",
      "failed",
    ]);
  });

  it("a cancelled run is told apart from one that could not start", () => {
    const build = (cancelled: boolean, step: string | null = null) =>
      stagesOf({ pull: pull("merged"), run: { ...run("failed", step), cancelled } }, usual)[1];
    expect(build(true)?.title).toBe("Build dibatalkan di GitHub");
    expect(build(true)?.text).toContain("Re-run all jobs");
    expect(build(true, "Build")?.title).toBe("Build dibatalkan di GitHub");
    expect(build(false)?.title).toBe("Build tidak dapat dimulai");
    expect(build(false)?.text).not.toContain("batal");
    // An earlier attempt at the same commit was refused by the server.
    const again = { ...run("failed"), cancelled: true };
    expect(states({ pull: pull("merged"), run: again }, { failure: failure() })).toEqual([
      "done",
      "failed",
      "todo",
    ]);
  });

  it("nothing spins while the user has to act", () => {
    const waiting = (progress: Parameters<typeof stagesOf>[0], more: Partial<Situation> = {}) =>
      stagesOf(progress, { ...usual, ...more }).find(({ state }) => state === "now");
    expect(waiting({ pull: pull("open"), run: null })?.waiting).toBe(true);
    expect(waiting({ pull: pull("merged"), run: null })?.waiting).toBeFalsy();
    expect(waiting({ pull: pull("merged"), run: run("running") })?.waiting).toBeFalsy();
    const late = waiting({ pull: pull("merged"), run: null }, { late: true });
    expect(late).toMatchObject({ waiting: true, next: "actions" });
    expect(late?.text).toContain("Actions");
    const foreign = waiting({ pull: pull("merged"), run: null }, { foreign: true });
    expect(foreign).toMatchObject({ waiting: true, next: "setup" });
    expect(foreign?.text).toContain("deploy.yml");
    expect(waiting({ pull: null, run: null })).toMatchObject({ waiting: true, next: "actions" });
  });
});

it("GitHub problems only the user can solve are told apart from a bad connection", () => {
  const engine = ["github", "github-admin"]
    .map((name) => readFileSync(new URL(`../../../engine/lib/${name}.js`, import.meta.url), "utf8"))
    .join("");
  for (const [text, inEngine] of [
    ["GitHub belum dihubungkan (panel: Sambungan › GitHub)", "GitHub belum dihubungkan"],
    [
      "GitHub App Shiplite belum dipasang; pasang dan pilih repositorinya di GitHub",
      "belum dipasang; pasang dan pilih",
    ],
    [
      "GitHub App sudah dihapus di GitHub, atau kuncinya dicabut; putuskan lalu hubungkan lagi",
      "GitHub App sudah dihapus di GitHub",
    ],
    ["GitHub App tidak lagi terpasang di akun GitHub", "GitHub App tidak lagi terpasang"],
    ["GitHub App ditangguhkan; aktifkan kembali", "GitHub App ditangguhkan"],
    [
      "GitHub App belum mendapat semua izin yang diperlukan",
      "GitHub App belum mendapat semua izin",
    ],
    [
      "repositori tidak ada, atau belum diizinkan untuk GitHub App",
      "repositori tidak ada, atau belum diizinkan untuk GitHub App",
    ],
    ["/etc/x.json rusak; putuskan lalu hubungkan lagi GitHub", "rusak; putuskan lalu hubungkan"],
  ] as const) {
    expect(engine, inEngine).toContain(inEngine);
    expect(githubBlocked(text), text).toBe(true);
  }
  for (const text of [
    "GitHub tidak menjawab dalam 15 detik",
    "GitHub sedang bermasalah (503); coba lagi nanti",
    "batas permintaan ke GitHub tercapai; coba lagi pukul 10.00",
    "Server tidak dapat dihubungi.",
    null,
  ])
    expect(githubBlocked(text), String(text)).toBe(false);
});

it("GitHub out of reach is not the same as not connected", () => {
  const state = (state: string, problem: string | null = null) =>
    githubReady({ state, problem } as Parameters<typeof githubReady>[0]);
  expect(state("ok")).toBe(true);
  expect(state("none")).toBe(false);
  expect(state("not-installed")).toBe(false);
  expect(state("broken", "GitHub App sudah dihapus di GitHub, atau kuncinya dicabut")).toBe(false);
  expect(state("broken", "GitHub tidak menjawab dalam 15 detik")).toBeNull();
  expect(state("broken", "GitHub sedang bermasalah (503); coba lagi nanti")).toBeNull();
  expect(githubReady(null)).toBeNull();
});

it("a rate limit is recognised by the words of the engine", () => {
  const words = "batas permintaan ke GitHub tercapai";
  const source = readFileSync(new URL("../../../engine/lib/github.js", import.meta.url), "utf8");
  expect(source).toContain(words);
  expect(rateLimited(`${words}; coba lagi dalam 30 menit`)).toBe(true);
  expect(rateLimited("GitHub tidak menjawab")).toBe(false);
  expect(rateLimited(null)).toBe(false);
});

describe("DNS mode of the domains", () => {
  const ok = { state: "ok" as const, text: "", fix: null };
  const unsure = { state: "unsure" as const, text: "", fix: null };
  const off = { state: "off" as const, text: "", fix: null };

  it("a choice belongs to the domain it was made for", () => {
    const picked = [{ domain: "a.example.com", mode: "auto" as const }];
    expect(chosenMode("a.example.com", picked, [], unsure)).toBe("auto");
    expect(chosenMode("b.example.net", picked, [], unsure)).toBe("manual");
    const stored = [{ domain: "b.example.net", mode: "manual" as const }];
    expect(chosenMode("b.example.net", picked, stored, ok)).toBe("manual");
    expect(chosenMode("a.example.com", picked, [], off)).toBe("manual");
    expect(chosenMode("c.example.com", [], [], ok)).toBe("auto");
    expect(chosenMode("c.example.com", [], [], null)).toBe("manual");
  });

  it("after a lost answer a refused retry does not claim that its mode is stored", () => {
    const first = { domain: "a.example.com", mode: "auto" as const };
    const other = { domain: "b.example.com", mode: "manual" as const };
    expect(dnsAfterRetry([first, other], [{ ...first }, other])).toEqual([first, other]);
    expect(dnsAfterRetry([first, other], [{ ...first, mode: "manual" }, other])).toEqual([other]);
    expect(dnsAfterRetry([first], [other])).toEqual([]);
    expect(dnsAfterRetry([], [first])).toEqual([]);
    expect(dnsAfterRetry([first], [])).toEqual([]);
  });

  it("after a refused change the domains in it are no longer known", () => {
    const a = { domain: "a.example.com", mode: "auto" as const };
    const b = { domain: "b.example.com", mode: "manual" as const };
    expect(notStored([a, b], [{ ...a, mode: "manual" }])).toEqual([b]);
    expect(notStored([a, b], [])).toEqual([a, b]);
  });

  it("only modes that are not stored yet need a code", () => {
    const a = { domain: "a.example.com", mode: "auto" as const };
    const b = { domain: "b.example.com", mode: "manual" as const };
    expect(unsavedModes([a], [a, b])).toEqual([b]);
    expect(unsavedModes([a, b], [{ ...a, mode: "manual" }, b])).toEqual([{ ...a, mode: "manual" }]);
    expect(unsavedModes([a, b], [a])).toEqual([]);
  });
});

describe("deploy.json of the repository", () => {
  const own = {
    ...parsedStatic(),
    domains: ["toko.example.com", "www.example.com", "toko.example.net"],
  };
  function parsedStatic() {
    return { name: "toko", type: "static", package: ["dist"], root: "dist" };
  }

  it("all its domains count, not only the first", () => {
    const form = formFrom(inspect({ "index.html": "x", "deploy.json": json(own) }));
    expect(form.locked).toBe(true);
    expect(domainsOf(form)).toEqual(own.domains);
    const typed = filled({ ...defaultsFor("node"), name: "", domain: "" });
    expect(domainsOf(typed)).toEqual(["toko.example.com"]);
    expect(domainsOf({ ...typed, domain: "" })).toEqual([]);
  });

  it("a problem starts with a plain sentence and keeps the exact rule", () => {
    expect(fileProblem('start: ["node", "<file>", ...argumen]')).toEqual({
      plain: "Perintah menjalankan aplikasi belum benar.",
      rule: 'start: ["node", "<file>", ...argumen]',
    });
    expect(fileProblem("domains[1]: bukan domain").plain).toBe("Domain belum benar.");
    expect(fileProblem("include: field tidak dikenal untuk type node").plain).toBe(
      "Isian include tidak dikenal.",
    );
    expect(fileProblem("deploy.json bukan JSON yang valid").plain).toBe(
      "Isi berkas belum dapat dipakai.",
    );
  });
});

describe("draft of an app from a repository", () => {
  let stored: Map<string, string>;
  beforeEach(() => {
    stored = new Map();
    vi.stubGlobal("localStorage", {
      getItem: (key: string) => stored.get(key) ?? null,
      setItem: (key: string, value: string) => stored.set(key, value),
      removeItem: (key: string) => stored.delete(key),
    });
  });
  const repo = { id: 7, fullName: "contoh/toko" };

  it("a reload continues with the same proposal and step", () => {
    const form = filled(formFrom(inspect(REPOS.laravel?.repo ?? {})));
    startDraft(form, [], repo);
    expect(readDraft("toko")).toMatchObject({ form, repo, step: "database" });
    saveStep("toko", "progress");
    expect(readDraft("toko")).toMatchObject({ form, repo, step: "progress" });
    expect(buildManifest(readDraft("toko")?.form ?? form)).toEqual(buildManifest(form));
  });

  it("drafts of 0.4, without a language or repository, still work", () => {
    const {
      language: _,
      base: _base,
      locked: _locked,
      ...old
    } = filled({
      ...defaultsFor("go"),
      name: "",
      domain: "",
    });
    stored.set("panel-new-app:toko", JSON.stringify({ form: old, step: 3, reserved: 4711 }));
    expect(readDraft("toko")).toMatchObject({
      form: { type: "binary", language: "go", base: null, locked: false },
      step: 3,
      repo: null,
    });
  });

  it("where 'continue' leads", () => {
    expect(resumeStep(null, null, false)).toBe(2);
    // Another browser: only the server knows that the app is bound.
    expect(resumeStep(null, null, true)).toBe("progress");
    startDraft(filled(formFrom(inspect(REPOS.go?.repo ?? {}))), [], repo);
    expect(resumeStep(readDraft("toko"), null, true)).toBe("database");
    // Filled in by hand, and bound later with github-link.
    startDraft(filled({ ...defaultsFor("node"), name: "", domain: "" }));
    expect(resumeStep(readDraft("toko"), null, false)).toBe(2);
    expect(resumeStep(readDraft("toko"), null, true)).toBe("progress");
    expect(setupPath("toko", "progress")).toBe("/apps/new?app=toko&step=progress");
  });

  it("modes of several domains, and the single one of an earlier version", () => {
    const form = filled({ ...defaultsFor("node"), name: "", domain: "" });
    const mode = { domain: "toko.example.com", mode: "manual" };
    startDraft(form, [{ domain: "toko.example.com", mode: "manual" }]);
    expect(readDraft("toko")?.dns).toEqual([mode]);
    stored.set("panel-new-app:toko", JSON.stringify({ form, dns: mode, step: 2 }));
    expect(readDraft("toko")?.dns).toEqual([mode]);
    const other = { ...mode, domain: "lain.example.com" };
    stored.set("panel-new-app:toko", JSON.stringify({ form, dns: [other, mode, 3], step: 2 }));
    expect(readDraft("toko")?.dns).toEqual([mode]);
  });

  it("what was sent in the last setup is remembered through later changes", () => {
    const form = filled(formFrom(inspect(REPOS.go?.repo ?? {})));
    startDraft(form, [], repo);
    expect(readDraft("toko")?.sent).toBeNull();
    saveSent("toko", { job: "j1", manifest: "A" });
    saveForm({ ...form, memory: "1G" }, [], repo);
    expect(readDraft("toko")?.sent).toEqual({ job: "j1", manifest: "A" });
    // Its start was not answered: what the pull request holds is no longer known.
    saveSent("toko", null);
    expect(readDraft("toko")?.sent).toBeNull();
    // Registered again: nothing was sent for this registration.
    startDraft(form, [], repo);
    expect(readDraft("toko")?.sent).toBeNull();
  });

  it("a reload does not start the wait for the build again", () => {
    startDraft(filled(formFrom(inspect(REPOS.go?.repo ?? {}))), [], repo);
    expect(waitingSince("toko", "pull/1", 1_000)).toBe(1_000);
    expect(waitingSince("toko", "pull/1", 9_000)).toBe(1_000);
    expect(waitingSince("toko", "pull/2", 9_000)).toBe(9_000);
  });

  describe("is only deleted when nothing in it can be lost", () => {
    const files = REPOS.go?.repo ?? {};
    const form = filled(formFrom(inspect(files)));
    const file = buildManifest(form);
    const read = (extra: object) =>
      inspect({ ...files, "deploy.json": json({ ...file, ...extra }) });
    const locked = { ...formFrom(read({})), name: "toko" };
    const cases: [string, AppForm, RepoRef | null, Inspection | null, boolean][] = [
      ["the file says the same", form, repo, read({}), true],
      ["the file says something else", form, repo, read({ memory: "512M" }), false],
      ["the repository was not read, or could not be", form, repo, null, false],
      ["there is no file to compare with", form, repo, inspect(files), false],
      ["the file is refused", form, repo, read({ memory: 5 }), false],
      ["another repository was read", form, { ...repo, id: 8 }, read({}), false],
      ["the form only showed the file", locked, repo, null, true],
      ["filled in by hand", form, null, null, true],
    ];
    it.each(cases)("%s", (_, form, repo, inspection, gone) => {
      startDraft(form, [], repo);
      endDraft("toko", inspection);
      expect(readDraft("toko") === null).toBe(gone);
    });
  });

  it("the unfinished app of a repository is found again", () => {
    startDraft(filled(formFrom(inspect(REPOS.go?.repo ?? {}))), [], repo);
    expect(draftOfRepo(7, ["kasir", "toko"])).toBe("toko");
    expect(draftOfRepo(7, ["kasir"])).toBeNull();
    expect(draftOfRepo(8, ["toko"])).toBeNull();
  });
});

it("the pages of a new app follow only the setup of that app, so it has no second notification", () => {
  const setup = { type: "github-setup", target: "toko" } as const;
  const page = (pathname: string, search: string) => ({ pathname, search });
  expect(followsSetup(setup, page("/apps/new", "?app=toko&step=setup"))).toBe(true);
  expect(followsSetup(setup, page("/apps/new", "?app=toko&step=progress"))).toBe(true);
  expect(followsSetup(setup, page("/apps/new", "?app=toko&step=check"))).toBe(false);
  expect(followsSetup(setup, page("/apps/new", "?app=kasir&step=setup"))).toBe(false);
  expect(followsSetup(setup, page("/apps/toko", ""))).toBe(false);
  expect(
    followsSetup({ type: "backup-now", target: "toko" }, page("/apps/new", "?app=toko&step=setup")),
  ).toBe(false);
});

it("removing a data folder never turns its backup into the backup of another folder", () => {
  const base = { type: "node", shared: ["data", "uploads"], backup: ["data/app.db"] };
  const form = {
    ...filled({ ...defaultsFor("node"), name: "", domain: "" }),
    ...{ base, shared: ["data", "uploads"], backup: true },
  };
  expect(buildManifest(form).backup).toEqual(["data/app.db"]);
  expect(buildManifest({ ...form, shared: ["uploads"] })).not.toHaveProperty("backup");
  expect(buildManifest({ ...form, shared: ["data"] }).backup).toEqual(["data/app.db"]);
  expect(buildManifest({ ...form, shared: ["data", "uploads", "logs"] }).backup).toEqual([
    "data/app.db",
    "logs",
  ]);
});
