import { beforeEach, describe, expect, it, vi } from "vitest";
import { detect, filesToRead } from "../../../engine/lib/detect.js";
import { appFolders, foundApps, inTree, servedFolder } from "../../../engine/lib/detect-apps.js";
import { conflicts, ManifestError, parseManifest } from "../../../engine/lib/manifest.js";
import { appWorkflow, repoFiles as engineFiles } from "../../../engine/lib/repo-files.js";
import type { AppFile, AppInfo, Inspection } from "../../web/src/api";
import {
  type AppForm,
  appWorkflowFor,
  buildManifest,
  formFrom,
  problemsByField,
  repoFiles,
} from "../../web/src/lib/manifest";
import {
  addressOf,
  byRepository,
  candidates,
  inspectionFor,
  memoryOf,
  pathsFrom,
  pathsProblem,
  sharingOf,
  unsetBuildNames,
  wantsBackend,
  watchOf,
  withServed,
} from "../../web/src/lib/repo-apps";
import { sharedAfterRemoval, siteUrl } from "../../web/src/pages/app/actions";
import { ownDrafts, readDraft, saveForm } from "../../web/src/pages/new-app/draft";
import {
  endGroup,
  type GroupItem,
  itemPath,
  markRegistered,
  nextInGroup,
  placeInGroup,
  readGroup,
  startGroup,
} from "../../web/src/pages/new-app/group";
import { neighboursOf } from "../../web/src/pages/new-app/neighbours";

const CATALOG = { node: ["22", "24"], php: ["8.4"], python: ["3.13"], go: [] };
const json = (value: unknown) => JSON.stringify(value);

/** What the panel receives for a repository with these files, found by the engine itself. */
function inspect(repo: Record<string, string>, files: AppFile[] = []): Inspection {
  const tree = Object.entries(repo).map(([path, text]) => ({ path, size: text.length }));
  const inputOf = (folder: string) => {
    const inside = inTree(tree, folder);
    const read = filesToRead(inside).flatMap((path) => {
      const text = repo[folder === "" ? path : `${folder}/${path}`];
      return text === undefined ? [] : [[path, text] as const];
    });
    return { tree: inside, files: Object.fromEntries(read), catalog: CATALOG };
  };
  const root = inputOf("");
  const { folders, more } = appFolders(tree);
  const inputs = folders.map((folder) => ({ folder, input: inputOf(folder) }));
  const apps = foundApps({ root, folders: inputs, repo: "shop" });
  return {
    ...detect(root),
    repo: { id: 7, fullName: "contoh/shop" },
    branch: "main",
    commit: "a".repeat(40),
    apps,
    more,
    servedBy: servedFolder(apps),
    files,
  };
}

const NEXT = {
  "web/package.json": json({ scripts: { build: "next build" }, dependencies: { next: "16.0.0" } }),
  "web/package-lock.json": "{}",
  "web/next.config.ts": 'export default { output: "standalone" };\n',
  "web/app/page.tsx": "x",
  "web/.env.example": "NEXT_PUBLIC_API_URL=\nAPI_URL=\n",
};
const LARAVEL = {
  "api/composer.json": json({ require: { php: "^8.3", "laravel/framework": "^13.0" } }),
  "api/composer.lock": "{}",
  "api/artisan": "x",
  "api/bootstrap/app.php": "x",
  "api/public/index.php": "x",
  "api/routes/api.php": "x",
  "api/storage/logs/.gitignore": "x",
};
const PAIR = { ...NEXT, ...LARAVEL };
const FASTAPI = {
  "requirements.txt": "fastapi\nuvicorn\n",
  "main.py": "from fastapi import FastAPI\napp = FastAPI()\n",
  "web/package.json": json({
    scripts: { build: "vite build" },
    devDependencies: { vite: "8.0.0" },
  }),
  "web/package-lock.json": "{}",
  "web/index.html": "x",
  "web/vite.config.ts": "x",
  "web/.env.example": "VITE_API_URL=\n",
};

const view = (whole: Inspection, folder: string) => {
  const own = inspectionFor(whole, { app: null, separate: folder !== "", folder });
  if (own === null) throw new Error(`nothing in ${folder}`);
  return own;
};
const filled = (form: AppForm, extra: Partial<AppForm> = {}): AppForm => ({
  ...form,
  domain: "toko.example.com",
  port: form.type === "static" ? null : 4500,
  ...extra,
});
const problems = (value: unknown) => {
  try {
    parseManifest(value);
    return [];
  } catch (error) {
    if (error instanceof ManifestError) return error.problems;
    throw error;
  }
};
const app = (name: string, extra: Partial<AppInfo> = {}) =>
  ({
    name,
    type: "node",
    domains: [],
    current: { release: "r1", sha: "a".repeat(40), at: "2026-12-27T00:00:00Z" },
    memoryLimit: null,
    port: null,
    ...extra,
  }) as AppInfo;
const REPO = { id: 7, fullName: "contoh/shop", separate: true };

const stored = new Map<string, string>();
const storage = {
  getItem: (key: string) => stored.get(key) ?? null,
  setItem: (key: string, value: string) => stored.set(key, value),
  removeItem: (key: string) => stored.delete(key),
};
beforeEach(() => {
  stored.clear();
  vi.stubGlobal("localStorage", storage);
  vi.stubGlobal("sessionStorage", storage);
  ownDrafts(null);
});

describe("one of several apps", () => {
  it("each has its own proposal, name and folder, and the engine accepts both on one domain", () => {
    const whole = inspect(PAIR);
    const [web, api] = [view(whole, "web"), view(whole, "api")];
    expect([web.language, web.framework, api.language, api.framework]).toEqual([
      "node",
      "next",
      "php",
      "laravel",
    ]);
    const site = buildManifest(filled({ ...formFrom(web), name: "shop-web" }));
    const paths = whole.apps.find(({ directory }) => directory === "api")?.paths ?? [];
    const back = buildManifest(
      filled({ ...formFrom(api), name: "shop-api" }, { port: 4501, paths }),
    );
    expect([site.directory, back.directory]).toEqual(["web", "api"]);
    expect(back.paths).toContain("/api");
    expect([problems(site), problems(back)]).toEqual([[], []]);
    expect(conflicts(parseManifest(back), [parseManifest(site)])).toEqual([]);
  });

  it("its file in the repository decides, wherever the folder is known from", () => {
    const manifest = { name: "kasir", type: "php", php: "8.4", directory: "api", root: "public" };
    const files = [{ name: "kasir", manifest, problems: [], workflow: true }];
    const whole = inspect(PAIR, files);
    for (const wanted of [
      { app: null, separate: true, folder: "api" },
      { app: "kasir", separate: true, folder: null },
    ]) {
      const own = inspectionFor(whole, wanted);
      expect(own?.existing).toEqual({
        deployJson: manifest,
        deployJsonProblems: [],
        workflow: true,
      });
      expect(own?.place?.folder).toBe("api");
      expect(own && formFrom(own)).toMatchObject({ name: "kasir", locked: true });
    }
    // The other app has none, although the repository has one.
    expect(view(whole, "web").existing.deployJson).toBeNull();
  });

  it("without a known folder nothing is guessed; the root stays as it is", () => {
    const whole = inspect(PAIR);
    expect(inspectionFor(whole, { app: "lain", separate: true, folder: null })).toBeNull();
    const single = inspect({ "index.html": "x" });
    expect(inspectionFor(single, { app: "situs", separate: false, folder: null })).toBe(single);
  });

  it("a frontend that the app in the root serves is built with it", () => {
    const whole = inspect(FASTAPI);
    expect(whole.servedBy).toBe("web");
    const merged = withServed(view(whole, ""), "web");
    const manifest = buildManifest(filled({ ...formFrom(merged), name: "shop" }));
    // First, because a Go program can have it inside (go:embed).
    expect(manifest.build).toMatch(/^\(cd web && npm ci && npm run build\) && \S/);
    expect(manifest.package).toContain("web/dist");
    expect(manifest.package).not.toContain("web");
    expect(manifest.node).toBe("24");
    expect(problems(manifest)).toEqual([]);
    expect(merged.envNames.map(({ name }) => name)).toContain("VITE_API_URL");
    expect(withServed(whole, null)).toBe(whole);
  });

  it("a pasted .env: names that only work during the build are pointed out until they have a value there", () => {
    const names = [
      { name: "VITE_API_URL", buildTime: true },
      { name: "SMTP_HOST", buildTime: false },
    ];
    const onServer = ["SMTP_HOST", "VITE_TITLE", "NEXT_PUBLIC_SITE", "MY_VITE_X"];
    expect(unsetBuildNames(names, onServer, {})).toEqual([
      "VITE_API_URL",
      "VITE_TITLE",
      "NEXT_PUBLIC_SITE",
    ]);
    const buildEnv = { VITE_API_URL: "", NEXT_PUBLIC_SITE: "x" };
    expect(unsetBuildNames(names, onServer, buildEnv)).toEqual(["VITE_TITLE"]);
  });

  it("the files and the workflow are the ones that the engine writes", () => {
    const own = view(inspect(PAIR), "web");
    const watch = watchOf(own, "web");
    expect(watch[0]).toBe("web/");
    for (const folders of [watch, [], ["apps/toko's/", "package-lock.json", "pnpm-lock.yaml"]])
      for (const branch of ["main", "rilis/[1]"])
        expect(appWorkflowFor(branch, "shop-web", folders)).toBe(
          appWorkflow(branch, "shop-web", folders),
        );
    for (const separate of [true, false]) {
      const { manifest, workflowName } = engineFiles("shop-web", separate);
      expect(repoFiles("shop-web", separate)).toEqual({ manifest, workflow: workflowName });
    }
  });
});

describe("values for the build", () => {
  const form = () => filled({ ...formFrom(view(inspect(PAIR), "web")), name: "shop-web" });

  it("are part of the file, and nothing is written for none", () => {
    expect(buildManifest(form())).not.toHaveProperty("build_env");
    const buildEnv = { NEXT_PUBLIC_API_URL: "https://toko.example.com/api" };
    const manifest = buildManifest({ ...form(), buildEnv });
    expect(manifest.build_env).toEqual(buildEnv);
    expect(problems(manifest)).toEqual([]);
  });

  it("a refused one is explained at its input", () => {
    const found = problems(buildManifest({ ...form(), buildEnv: { API_SECRET: "x" } }));
    const { fields, other } = problemsByField(found, form());
    expect(other).toEqual([]);
    expect(fields.buildEnv).toMatch(/^API_SECRET: .*rahasia/);
  });

  it("the address of the backend is offered where a name asks for it", () => {
    expect(
      ["API_URL", "NEXT_PUBLIC_API_URL", "VITE_API_BASE", "BACKEND_HOST", "NUXT_PUBLIC_API"].filter(
        wantsBackend,
      ),
    ).toHaveLength(5);
    expect(
      ["API_KEY", "API_TOKEN_URL", "APP_URL", "DATABASE_URL", "CAPITAL_URL"].filter(wantsBackend),
    ).toEqual([]);
  });
});

describe("sharing one domain", () => {
  const { apps } = inspect(PAIR);

  it("the frontend answers everything, the backend its part", () => {
    expect(sharingOf(apps)).toEqual({ main: "web", parts: ["api"] });
    expect(sharingOf(apps.filter(({ role }) => role === "backend"))).toBeNull();
    // Beside an app that is there already, a backend alone is a part.
    expect(
      sharingOf(
        apps.filter(({ role }) => role === "backend"),
        true,
      ),
    ).toEqual({
      main: null,
      parts: ["api"],
    });
    expect(sharingOf([])).toBeNull();
  });

  it("the parts follow the rules of the engine", () => {
    const base = buildManifest(
      filled({ ...formFrom(view(inspect(PAIR), "api")), name: "shop-api" }),
    );
    for (const text of [
      "/api",
      "/api /storage/",
      "/a-b.c/~x",
      "/",
      "api",
      "/api/*",
      "/api /API/v1",
      "/..",
      "/a//b",
      "/a%20b",
      Array.from({ length: 11 }, (_, i) => `/p${i}`).join(" "),
    ]) {
      const paths = pathsFrom(text);
      expect([text, pathsProblem(paths) === null]).toEqual([
        text,
        problems({ ...base, paths }).length === 0,
      ]);
    }
    expect(pathsProblem([])).not.toBeNull();
    expect(pathsProblem(["/api/v1"], ["/api"])).toMatch(/sudah dipakai/);
    expect(pathsProblem(["/apix"], ["/api"])).toBeNull();
  });

  it("the limits of the chosen apps are added; a static site has none", () => {
    expect(memoryOf(apps)).toBeGreaterThan(0);
    expect(memoryOf([{ manifest: { type: "static" } }])).toBe(0);
  });
});

describe("apps that are on the server already", () => {
  const whole = inspect(PAIR);
  const web = app("toko-web", { repo: REPO });

  it("are found by their folder, their file, or their name", () => {
    const names = (folderOf: (name: string) => string | null, own = web, from = whole) =>
      candidates(from, [own], folderOf).map(({ found, app }) => [found.directory, app?.name]);
    const none = [
      ["api", undefined],
      ["web", undefined],
    ];
    const added = [
      ["api", undefined],
      ["web", "toko-web"],
    ];
    const sorted = (list: unknown[][]) => [...list].sort();
    expect(sorted(names(() => null))).toEqual(none);
    expect(sorted(names(() => "web"))).toEqual(added);
    const file = { name: "toko-web", manifest: { directory: "web" }, problems: [], workflow: true };
    expect(sorted(names(() => null, web, { ...whole, files: [file] }))).toEqual(added);
    const suggested = whole.apps.find(({ directory }) => directory === "web")?.name ?? "";
    expect(sorted(names(() => null, app(suggested, { repo: REPO })))[1]).toEqual([
      "web",
      suggested,
    ]);
    // Of another repository.
    expect(sorted(names(() => "web", app("x", { repo: { ...REPO, id: 8 } })))).toEqual(none);
  });

  it("stand together in the list, under the name of their repository", () => {
    const list = [web, app("blog"), app("toko-api", { repo: REPO })];
    expect(byRepository(list).map(({ app, group }) => [app.name, group])).toEqual([
      ["blog", null],
      ["toko-web", "contoh/shop"],
      ["toko-api", "contoh/shop"],
    ]);
    expect(byRepository([web])).toEqual([{ app: web, group: null }]);
  });

  it("the address of a backend is its part of the domain", () => {
    const api = app("toko-api", { domains: ["toko.example.com"], paths: ["/api", "/storage"] });
    expect(addressOf(api)).toBe("toko.example.com/api");
    expect(siteUrl(api)).toBe("https://toko.example.com/api");
    expect(addressOf(web)).toBeNull();
  });

  it("removing one says what its partner answers from then on", () => {
    const domains = ["toko.example.com"];
    const main = app("toko-web", { domains });
    const part = app("toko-api", { domains, paths: ["/api"] });
    expect(sharedAfterRemoval(main, [main, part])).toMatch(/toko-api tetap menjawab.*404/);
    expect(sharedAfterRemoval(part, [main, part])).toMatch(
      /toko\.example\.com\/api dijawab oleh toko-web/,
    );
    expect(sharedAfterRemoval(part, [part, app("blog")])).toBe("");
  });

  it("their addresses are offered to the next app, also before the first deployment", () => {
    const form = filled(formFrom(view(whole, "api")), { name: "toko-api", port: 4501 });
    saveForm({ ...form, paths: ["/api"] }, [], { ...REPO, folder: "api" });
    const waiting = app("toko-api", { type: null, current: null, repo: REPO });
    expect(neighboursOf(7, "toko-web", [web, waiting])).toEqual([
      { name: "toko-api", site: "https://toko.example.com/api", local: null },
    ]);
    const running = app("toko-api", {
      repo: REPO,
      domains: ["api.example.com"],
      paths: [],
      port: 4501,
    });
    expect(neighboursOf(7, "toko-web", [running])).toEqual([
      { name: "toko-api", site: "https://api.example.com", local: "http://127.0.0.1:4501" },
    ]);
    expect(neighboursOf(8, null, [running])).toEqual([]);
  });
});

describe("the chosen apps, one after another", () => {
  const item = (folder: string, extra: Partial<GroupItem> = {}): GroupItem => ({
    folder,
    name: `shop-${folder}`,
    domain: "",
    paths: [],
    separate: true,
    serves: null,
    app: null,
    ...extra,
  });

  it("the next one is the first that is not registered, under whatever name it was", () => {
    startGroup({ repo: 7, items: [item("api"), item("web")] });
    expect(nextInGroup(7)?.folder).toBe("api");
    markRegistered(7, "api", "kasir");
    expect(nextInGroup(7)?.folder).toBe("web");
    expect(placeInGroup(7, ({ app }) => app === "kasir")).toEqual({ at: 1, of: 2 });
    markRegistered(7, "web", "shop-web");
    expect(nextInGroup(7)).toBeNull();
    expect(readGroup(8)).toBeNull();
    endGroup();
    expect(readGroup(7)).toBeNull();
  });

  it("belongs to the person and the space that chose them", () => {
    ownDrafts({ username: "budi", shared: true, space: "toko" });
    startGroup({ repo: 7, items: [item("api")] });
    ownDrafts({ username: "budi", shared: true, space: "blog" });
    expect(readGroup(7)).toBeNull();
    ownDrafts({ username: "budi", shared: true, space: "toko" });
    expect(readGroup(7)?.items).toHaveLength(1);
  });

  it("something else in the storage is no choice", () => {
    for (const text of ["x", "{}", json({ repo: 7, items: [{ folder: 1 }] })]) {
      stored.set("panel-new-group:", text);
      expect(readGroup(7)).toBeNull();
    }
  });

  it("the address of the root and of a folder", () => {
    expect(itemPath(7, { folder: "" })).toBe("/apps/new?repo=7&folder=.");
    expect(itemPath(7, { folder: "apps/web" })).toBe("/apps/new?repo=7&folder=apps%2Fweb");
  });

  it("a draft keeps the folder and the build values; one of before has none", () => {
    const form = filled(formFrom(view(inspect(PAIR), "web")), {
      name: "shop-web",
      buildEnv: { NEXT_PUBLIC_API_URL: "/api" },
    });
    saveForm(form, [], { ...REPO, folder: "web" });
    expect(readDraft("shop-web")).toMatchObject({ form, repo: { ...REPO, folder: "web" } });
    const { directory: _, buildEnv: __, paths: ___, ...old } = form;
    stored.set("panel-new-app:shop-web", json({ form: old, step: 2 }));
    expect(readDraft("shop-web")?.form).toMatchObject({ directory: "", buildEnv: {}, paths: [] });
  });
});
