// @ts-check
// In-memory fake GitHub for tests: GitHub App from a manifest, installations, installation tokens, repository lists, and
// repository contents (git objects with real shas, branches, pull requests, secrets, and workflow runs).
// What the real GitHub checks is checked here too (JWT signature and lifetime, token permissions and repositories), so a
// wrong request fails as it would for real.
import assert from "node:assert/strict";
import crypto from "node:crypto";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
/** @type {any} */
const nacl = require("../../vendor/tweetnacl/nacl-fast.js");
const { blake2b } = require("../../vendor/noble-hashes/blake2.js");

/**
 * Open a sealed box with the recipient's key, as GitHub does.
 * @param {string} sealed base64
 * @param {string} publicKey base64
 * @param {string} openingKey base64
 */
export function openSealed(sealed, publicKey, openingKey) {
  const box = Buffer.from(sealed, "base64");
  const recipient = Buffer.from(publicKey, "base64");
  const ephemeral = box.subarray(0, 32);
  const nonce = blake2b(Buffer.concat([ephemeral, recipient]), { dkLen: 24 });
  const opened = nacl.box.open(box.subarray(32), nonce, ephemeral, Buffer.from(openingKey, "base64"));
  if (opened === null) throw new Error("sealed box tidak dapat dibuka");
  return Buffer.from(opened).toString("utf8");
}

/** Throwaway App key, made on every test run. */
const KEYS = crypto.generateKeyPairSync("rsa", {
  modulusLength: 2048,
  publicKeyEncoding: { type: "spki", format: "pem" },
  privateKeyEncoding: { type: "pkcs1", format: "pem" },
});
export const APP_PEM = KEYS.privateKey;

/** @typedef {{ id: number, full_name: string, private: boolean, pushed_at: string | null, default_branch?: string, archived?: boolean }} FakeRepo */
/** @typedef {{ mode: string, type: string, sha: string }} FakeFile */
/** @typedef {{ id: number, account: { id: number, login: string } | null, suspended_at: string | null, repos: FakeRepo[] }} FakeInstallation */
/** @typedef {{ method: string, path: string, query: Record<string, string>, body: any, auth: string | null }} FakeRequest */
/** @typedef {{ installation: number, repositoryIds: number[] | null, permissions: Record<string, string> }} FakeToken */

/** @param {number} id @param {string} [name] @returns {FakeRepo} */
export const fakeRepo = (id, name = `contoh/repo-${id}`) => ({ id, full_name: name, private: true, pushed_at: "2026-11-24T09:00:00Z" });

const sha1 = (/** @type {string} */ type, /** @type {Buffer} */ data) => crypto.createHash("sha1").update(`${type} ${data.length}\0`).update(data).digest("hex");
const missing = () => answer(404, { message: "Not Found" });
const invalid = (/** @type {string} */ message) => answer(422, { message });

/** The contents of one repository. */
export class FakeContents {
  /** @type {Map<string, Buffer>} */
  blobs = new Map();
  /** @type {Map<string, (FakeFile & { path: string })[]>} */
  trees = new Map();
  /** @type {Map<string, { tree: string, parents: string[], message: string }>} */
  commits = new Map();
  /** Branch to sha. @type {Map<string, string>} */
  refs = new Map();
  /** @type {any[]} */
  pulls = [];
  /** @type {Map<string, { encrypted_value: string, key_id: string, updated_at?: string }>} */
  secrets = new Map();
  /** Organisation secrets visible to this repository; null = a personal repository. @type {string[] | null} */
  organizationSecrets = null;
  /** @type {any[]} */
  runs = [];
  /** Jobs by run id. @type {Record<number, any[]>} */
  jobs = {};
  /** Logs by job id; none = deleted by GitHub. @type {Map<number, Buffer>} */
  logs = new Map();
  /** The recursive listing is truncated after this many entries. */
  treeLimit = Number.POSITIVE_INFINITY;
  box = nacl.box.keyPair();

  /** @param {() => Date} [clock] GitHub's own clock */
  constructor(clock = () => new Date()) {
    this.clock = clock;
  }

  /** @param {string | Buffer} content @returns {FakeFile} */
  blob(content) {
    const data = Buffer.from(content);
    const sha = sha1("blob", data);
    this.blobs.set(sha, data);
    return { mode: "100644", type: "blob", sha };
  }

  /** @param {Map<string, FakeFile>} files full path to file @returns {string} sha */
  writeTree(files) {
    /** @type {Map<string, FakeFile>} */
    const entries = new Map();
    /** @type {Map<string, Map<string, FakeFile>>} */
    const folders = new Map();
    for (const [path, file] of files) {
      const [first = "", ...rest] = path.split("/");
      if (rest.length === 0) entries.set(first, file);
      else folders.set(first, (folders.get(first) ?? new Map()).set(rest.join("/"), file));
    }
    for (const [name, inside] of folders) entries.set(name, { mode: "040000", type: "tree", sha: this.writeTree(inside) });
    const list = [...entries].map(([path, file]) => ({ path, ...file }));
    const key = (/** @type {{ path: string, type: string }} */ e) => (e.type === "tree" ? `${e.path}/` : e.path);
    list.sort((a, b) => Buffer.compare(Buffer.from(key(a)), Buffer.from(key(b))));
    const sha = sha1("tree", Buffer.concat(list.map((e) => Buffer.concat([Buffer.from(`${e.mode.replace(/^0/, "")} ${e.path}\0`), Buffer.from(e.sha, "hex")]))));
    this.trees.set(sha, list);
    return sha;
  }

  /** @param {string} tree @param {string} [prefix] @returns {(FakeFile & { path: string })[]} all entries, folders included */
  walk(tree, prefix = "") {
    return (this.trees.get(tree) ?? []).flatMap((e) => [{ ...e, path: prefix + e.path }, ...(e.type === "tree" ? this.walk(e.sha, `${prefix}${e.path}/`) : [])]);
  }

  /** @param {string} tree @returns {Map<string, FakeFile>} */
  flat(tree) {
    return new Map(this.walk(tree).filter((e) => e.type !== "tree").map(({ path, ...file }) => [path, file]));
  }

  /** @param {string} tree @param {string[]} parents @param {string} message */
  commit(tree, parents, message) {
    const sha = sha1("commit", Buffer.from(JSON.stringify([tree, parents, message, this.commits.size])));
    this.commits.set(sha, { tree, parents, message });
    return sha;
  }

  /**
   * Push one commit to a branch. null deletes the file; an object is stored as is (symlink, submodule).
   * @param {Record<string, string | null | FakeFile>} changes
   * @param {string} [branch]
   */
  push(changes, branch = "main") {
    const parent = this.refs.get(branch);
    const files = parent === undefined ? new Map() : this.flat(this.commits.get(parent)?.tree ?? "");
    for (const [path, change] of Object.entries(changes)) {
      if (change === null) files.delete(path);
      else files.set(path, typeof change === "string" ? this.blob(change) : change);
    }
    const sha = this.commit(this.writeTree(files), parent === undefined ? [] : [parent], "push");
    this.refs.set(branch, sha);
    return sha;
  }

  /** File contents on a branch. @param {string} [branch] @returns {Record<string, string>} */
  files(branch = "main") {
    const tree = this.commits.get(this.refs.get(branch) ?? "")?.tree ?? "";
    return Object.fromEntries([...this.flat(tree)].map(([path, { sha }]) => [path, this.blobs.get(sha)?.toString("utf8") ?? ""]));
  }

  /** Squash-merge a pull request, as its owner would. @param {any} pull @param {string} at */
  merge(pull, at) {
    const before = this.files(pull.base.ref);
    const added = Object.fromEntries(Object.entries(this.files(pull.head.ref)).filter(([path]) => !(path in before)));
    const sha = this.push(added, pull.base.ref);
    Object.assign(pull, { state: "closed", merged_at: at, merge_commit_sha: sha });
    return sha;
  }

  /** A secret's value after opening it. @param {string} name */
  secret(name) {
    const { publicKey, secretKey } = this.box;
    const stored = this.secrets.get(name);
    return stored === undefined ? null : openSealed(stored.encrypted_value, Buffer.from(publicKey).toString("base64"), Buffer.from(secretKey).toString("base64"));
  }

  /** @param {string} from @param {string} to */
  isAncestor(from, to) {
    const todo = [to];
    for (let sha = todo.pop(); sha !== undefined; sha = todo.pop()) {
      if (sha === from) return true;
      todo.push(...(this.commits.get(sha)?.parents ?? []));
    }
    return false;
  }

  /**
   * @param {FakeRepo} repo
   * @param {Record<string, string>} granted permissions of the token
   * @param {FakeRequest} request path relative to /repos/<owner>/<repo>
   * @returns {Response}
   */
  route(repo, granted, { method, path, query, body }) {
    const refused = answer(403, { message: "Resource not accessible by integration" });
    const can = (/** @type {string} */ name) => granted[name] === "write" || (method === "GET" && granted[name] === "read");
    if (repo.archived && method !== "GET") return answer(403, { message: "Repository was archived so is read-only." });
    const [, area = "", ...rest] = path.split("/").map(decodeURIComponent);
    const last = rest.at(-1) ?? "";
    if (area === "git") {
      if (!can("contents")) return refused;
      if (this.refs.size === 0) return answer(409, { message: "Git Repository is empty." });
      const branch = rest.slice(2).join("/");
      if (method === "GET" && rest[0] === "ref") {
        const sha = this.refs.get(branch);
        return sha === undefined ? missing() : answer(200, { ref: `refs/heads/${branch}`, object: { type: "commit", sha } });
      }
      if (method === "GET" && rest[0] === "commits") {
        const commit = this.commits.get(last);
        return commit === undefined ? missing() : answer(200, { sha: last, message: commit.message, tree: { sha: commit.tree }, parents: commit.parents.map((sha) => ({ sha })) });
      }
      if (method === "GET" && rest[0] === "trees") {
        const sha = this.commits.get(last)?.tree ?? last;
        if (!this.trees.has(sha)) return missing();
        const all = query.recursive === undefined ? (this.trees.get(sha) ?? []) : this.walk(sha);
        const limit = query.recursive === undefined ? Number.POSITIVE_INFINITY : this.treeLimit;
        const size = (/** @type {FakeFile} */ e) => (e.type === "blob" ? { size: this.blobs.get(e.sha)?.length ?? 0 } : {});
        return answer(200, { sha, tree: all.slice(0, limit).map((e) => ({ ...e, ...size(e) })), truncated: all.length > limit });
      }
      if (method === "GET" && rest[0] === "blobs") {
        const data = this.blobs.get(last);
        // Like the real one: base64 with line breaks.
        return data === undefined ? missing() : answer(200, { sha: last, size: data.length, encoding: "base64", content: data.toString("base64").replace(/(.{60})/g, "$1\n") });
      }
      if (method === "POST" && rest[0] === "trees") {
        const files = this.flat(this.commits.get(body.base_tree)?.tree ?? body.base_tree);
        for (const { path: file, mode, type, content, sha } of body.tree) {
          if (file.startsWith(".github/workflows/") && granted.workflows !== "write") return refused;
          if (sha !== undefined && (content !== undefined || !this.blobs.has(sha))) return invalid("tree.sha is not a valid blob");
          files.set(file, { ...(sha === undefined ? this.blob(content) : { sha }), mode, type });
        }
        return answer(201, { sha: this.writeTree(files) });
      }
      if (method === "POST" && rest[0] === "commits") {
        if (!this.trees.has(body.tree) || !body.parents.every((/** @type {string} */ sha) => this.commits.has(sha))) return invalid("Tree SHA does not exist");
        return answer(201, { sha: this.commit(body.tree, body.parents, body.message) });
      }
      if (method === "POST" && rest[0] === "refs") {
        const name = body.ref.replace(/^refs\/heads\//, "");
        if (this.refs.has(name)) return invalid("Reference already exists");
        this.refs.set(name, body.sha);
        return answer(201, { ref: body.ref });
      }
      if (method === "PATCH" && rest[0] === "refs") {
        const old = this.refs.get(branch);
        if (old === undefined) return invalid("Reference does not exist");
        assert.equal(body.force, false, "force-push");
        if (!this.isAncestor(old, body.sha)) return invalid("Update is not a fast forward");
        this.refs.set(branch, body.sha);
        return answer(200, { ref: `refs/heads/${branch}` });
      }
    }
    if (area === "pulls") {
      if (!can("pull_requests")) return refused;
      if (method === "GET") {
        const found = this.pulls.filter(
          (p) =>
            (query.state === "all" || p.state === (query.state ?? "open")) &&
            (query.head === undefined || query.head === `${repo.full_name.split("/")[0]}:${p.head.ref}`) &&
            (query.base === undefined || query.base === p.base.ref),
        );
        return answer(200, found.toReversed());
      }
      if (method === "PATCH") {
        const pull = this.pulls.find((p) => String(p.number) === last);
        return pull === undefined ? missing() : answer(200, Object.assign(pull, body));
      }
      const [head, base] = [this.refs.get(body.head), this.refs.get(body.base)];
      if (head === undefined || base === undefined) return invalid("Validation Failed");
      if (this.pulls.some((p) => p.state === "open" && p.head.ref === body.head && p.base.ref === body.base)) return invalid("A pull request already exists");
      if (this.isAncestor(head, base)) return invalid("No commits between main and shiplite/setup");
      const number = this.pulls.length + 1;
      const pull = {
        number, title: body.title, body: body.body, state: "open", merged_at: null, html_url: `https://github.com/${repo.full_name}/pull/${number}`,
        head: { ref: body.head, sha: head, repo: { id: repo.id } }, base: { ref: body.base },
      };
      this.pulls.push(pull);
      return answer(201, pull);
    }
    if (area === "actions" && rest[0] === "secrets") {
      if (!can("secrets")) return refused;
      if (method === "GET" && rest.length === 1) return answer(200, { total_count: this.secrets.size, secrets: [...this.secrets.keys()].map((name) => ({ name })) });
      if (method === "GET" && last === "public-key") return answer(200, { key_id: "key-1", key: Buffer.from(this.box.publicKey).toString("base64") });
      if (method === "GET") {
        const secret = this.secrets.get(last);
        return secret === undefined ? missing() : answer(200, { name: last, created_at: secret.updated_at, updated_at: secret.updated_at });
      }
      if (method === "PUT") {
        const created = !this.secrets.has(last);
        this.secrets.set(last, { ...body, updated_at: this.clock().toISOString().replace(/\.\d+Z$/, "Z") });
        return created ? answer(201, {}) : new Response(null, { status: 204 });
      }
      if (method === "DELETE") return this.secrets.delete(last) ? new Response(null, { status: 204 }) : missing();
    }
    if (area === "actions" && rest[0] === "organization-secrets" && method === "GET") {
      if (!can("secrets")) return refused;
      // Measured on github.com on 2026-12-23: a repository of a personal account gets 422, not 404.
      if (this.organizationSecrets === null) return answer(422, { message: "Validation Failed" });
      const from = (Number(query.page ?? 1) - 1) * Number(query.per_page ?? 30);
      const page = this.organizationSecrets.slice(from, from + Number(query.per_page ?? 30));
      return answer(200, { total_count: this.organizationSecrets.length, secrets: page.map((name) => ({ name })) });
    }
    if (area === "contents" && method === "GET") {
      if (!can("contents")) return refused;
      const file = this.flat(this.commits.get(query.ref ?? "")?.tree ?? "").get(rest.join("/"));
      const data = this.blobs.get(file?.sha ?? "");
      if (file === undefined || data === undefined) return missing();
      return answer(200, { type: "file", size: data.length, encoding: "base64", content: data.toString("base64").replace(/(.{60})/g, "$1\n") });
    }
    if (area === "actions" && method === "GET") {
      if (!can("actions")) return refused;
      if (rest[0] === "workflows" && last === "runs") {
        if (this.files(repo.default_branch)[`.github/workflows/${rest[1]}`] === undefined) return missing();
        const runs = this.runs.filter((run) => run.path === undefined || run.path === `.github/workflows/${rest[1]}`).filter((run) => query.branch === undefined || run.head_branch === query.branch);
        return answer(200, { total_count: runs.length, workflow_runs: runs.toReversed().slice(0, Number(query.per_page ?? 30)) });
      }
      if (rest[0] === "jobs" && last === "logs") {
        return this.logs.has(Number(rest[1])) ? new Response(null, { status: 302, headers: { location: signedLog(repo.id, Number(rest[1])) } }) : missing();
      }
      if (rest[0] === "runs" && last === "jobs") return answer(200, { jobs: this.jobs[Number(rest[1])] ?? [] });
    }
    return missing();
  }
}

/** The storage behind the log request; its address is signed: whoever has it can read the log. */
const STORAGE = "https://productionresultssa7.blob.core.windows.net";
export const SIGNATURE = "tanda-tangan-contoh";
const signedLog = (/** @type {number} */ repo, /** @type {number} */ job) => `${STORAGE}/actions-results/${repo}/${job}/logs.txt?sp=r&sig=${SIGNATURE}`;

/** @param {FakeRepo[]} repos @param {Partial<FakeInstallation>} [over] @returns {FakeInstallation} */
export const fakeInstallation = (repos, over = {}) => ({ id: 501, account: { id: 9001, login: "contoh" }, suspended_at: null, repos, ...over });

/**
 * @param {number} status
 * @param {unknown} data
 * @param {Record<string, string>} [headers]
 */
export const answer = (status, data, headers = {}) => new Response(JSON.stringify(data), { status, headers: { "content-type": "application/json", ...headers } });

/**
 * @param {{ now?: () => Date, owner?: { id?: number, login: string, type: string }, installations?: FakeInstallation[] }} [options]
 */
export function fakeGithub(options = {}) {
  const now = options.now ?? (() => new Date());
  const github = {
    /** The App that exists on GitHub; exists false = deleted by its owner. */
    app: { id: 4242, slug: "shiplite-uji-ab12", name: "Shiplite uji ab12", owner: options.owner ?? { id: 9001, login: "contoh", type: "User" }, exists: true },
    /** Valid one-time codes for the manifest exchange. @type {Set<string>} */
    codes: new Set(),
    installations: options.installations ?? [],
    /** Permissions the owner granted when creating the App. @type {Record<string, string>} */
    granted: { contents: "write", workflows: "write", secrets: "write", pull_requests: "write", actions: "read", metadata: "read" },
    /** @type {Map<string, FakeToken>} */
    tokens: new Map(),
    /** Contents by repository id; created through contents(). @type {Map<number, FakeContents>} */
    repos: new Map(),
    /** Old name to id, for the redirect after a rename. @type {Map<string, number>} */
    oldNames: new Map(),
    /** GitHub's clock, which may differ from the server's. */
    clock: now,
    /** @type {FakeRequest[]} */
    requests: [],
    /** Requests to any other host than the API. @type {{ method: string, url: string, headers: Headers }[]} */
    downloads: [],
    /** Force an answer of the log storage; undefined = normal. @type {(method: string, url: URL) => Response | undefined} */
    storageHook: () => undefined,
    /** Force an answer (or network error) for certain requests; undefined = normal. @type {(request: FakeRequest) => Response | undefined} */
    hook: () => undefined,
    fetch: /** @type {typeof fetch} */ (/** @type {unknown} */ (handle)),
  };

  /** A new code, as in GitHub's callback address. */
  const newCode = () => {
    const code = crypto.randomBytes(20).toString("hex");
    github.codes.add(code);
    return code;
  };

  /** Contents of this repository; empty on the first call. @param {number} id */
  const contents = (id) => {
    const known = github.repos.get(id) ?? new FakeContents(() => github.clock());
    github.repos.set(id, known);
    return known;
  };

  /** @param {FakeRequest} request @returns {Response | null} null = valid JWT */
  function refuseJwt(request) {
    const [head = "", claims = "", signature = ""] = (request.auth ?? "").split(".");
    const broken = answer(401, { message: "A JSON web token could not be decoded" });
    if (!crypto.verify("sha256", Buffer.from(`${head}.${claims}`), KEYS.publicKey, Buffer.from(signature, "base64url"))) return broken;
    assert.deepEqual(JSON.parse(Buffer.from(head, "base64url").toString()), { alg: "RS256", typ: "JWT" });
    const { iat, exp, iss } = JSON.parse(Buffer.from(claims, "base64url").toString());
    const seconds = now().getTime() / 1000;
    if (!Number.isInteger(iat) || iat > seconds) return answer(401, { message: "'Issued at' claim ('iat') must be an Integer representing the time that the assertion was issued" });
    if (!Number.isInteger(exp) || exp <= seconds || exp > seconds + 600) return answer(401, { message: "'Expiration time' claim ('exp') is too far in the future" });
    if (!github.app.exists || iss !== String(github.app.id)) return answer(404, { message: "Integration not found" });
    return null;
  }

  /** @param {FakeRequest} request */
  function mint(request) {
    const installation = github.installations.find((i) => request.path === `/app/installations/${i.id}/access_tokens`);
    if (installation === undefined) return answer(404, { message: "Not Found" });
    if (installation.suspended_at !== null) return answer(403, { message: "This installation has been suspended" });
    const { repository_ids: ids = null, permissions = github.granted } = request.body ?? {};
    if (ids?.some((/** @type {number} */ id) => !installation.repos.some((repo) => repo.id === id))) {
      return answer(422, { message: "There is at least one repository that does not exist or is not accessible to the parent installation." });
    }
    const missing = Object.entries(permissions).some(([name, level]) => github.granted[name] !== "write" && github.granted[name] !== level);
    if (missing) return answer(422, { message: "The permissions requested are not granted to this installation." });
    const token = `ghs_${crypto.randomBytes(280).toString("base64url")}`;
    github.tokens.set(token, { installation: installation.id, repositoryIds: ids, permissions });
    const repositories = ids === null ? undefined : installation.repos.filter((repo) => ids.includes(repo.id));
    return answer(201, { token, expires_at: new Date(now().getTime() + 3_600_000).toISOString(), permissions, repositories });
  }

  /** @param {FakeRequest} request */
  function route(request) {
    const { method, path, query } = request;
    const code = /^\/app-manifests\/([^/]+)\/conversions$/.exec(path)?.[1];
    if (method === "POST" && code !== undefined) {
      if (!github.codes.delete(code)) return answer(404, { message: "Not Found" });
      const { id, slug, name, owner } = github.app;
      return answer(201, { id, slug, name, owner, html_url: `https://github.com/apps/${slug}`, pem: APP_PEM, client_id: "Iv1.contoh", client_secret: "rahasia-klien-contoh", webhook_secret: null });
    }
    if (path.startsWith("/app/")) {
      const refused = refuseJwt(request);
      if (refused !== null) return refused;
      if (method === "POST") return mint(request);
      if (path === "/app/installations") return answer(200, github.installations.map(({ repos: _repos, ...rest }) => rest));
      return answer(404, { message: "Not Found" });
    }
    const token = github.tokens.get(request.auth ?? "");
    if (token === undefined) return answer(401, { message: "Bad credentials" });
    const installation = github.installations.find((i) => i.id === token.installation);
    const repos = (installation?.repos ?? []).filter((repo) => token.repositoryIds?.includes(repo.id) ?? true);
    if (method === "GET" && path === "/installation/repositories") {
      const size = Number(query.per_page ?? 30);
      const start = (Number(query.page ?? 1) - 1) * size;
      return answer(200, { total_count: repos.length, repositories: repos.slice(start, start + size) });
    }
    const byId = repos.find((r) => path === `/repositories/${r.id}`);
    if (method === "GET" && byId !== undefined) {
      const owner = { login: byId.full_name.split("/")[0], type: contents(byId.id).organizationSecrets === null ? "User" : "Organization" };
      return answer(200, { default_branch: "main", archived: false, disabled: false, owner, ...byId });
    }
    const inside = repos.find((r) => path.startsWith(`/repositories/${r.id}/`));
    if (inside !== undefined) return contents(inside.id).route({ default_branch: "main", ...inside }, token.permissions, { ...request, path: path.slice(`/repositories/${inside.id}`.length) });
    const [, owner = "", name = ""] = /^\/repos\/([^/]+)\/([^/]+)/.exec(path) ?? [];
    if (github.oldNames.has(`${owner}/${name}`)) return answer(301, { message: "Moved Permanently" });
    const repo = repos.find((r) => r.full_name === `${owner}/${name}`);
    if (repo === undefined) return answer(404, { message: "Not Found" });
    return contents(repo.id).route({ default_branch: "main", ...repo }, token.permissions, { ...request, path: path.slice(`/repos/${owner}/${name}`.length) });
  }

  /** Like the real storage: HEAD tells the size, "bytes=<start>-" works, a suffix range is ignored. @param {URL} url @param {string} method @param {Headers} headers */
  function download(url, method, headers) {
    github.downloads.push({ method, url: url.href, headers });
    const forced = github.storageHook(method, url);
    if (forced !== undefined) return forced;
    const [, repo, job] = /^\/actions-results\/(\d+)\/(\d+)\/logs\.txt$/.exec(url.pathname) ?? [];
    const log = github.repos.get(Number(repo))?.logs.get(Number(job));
    if (url.origin !== STORAGE || url.searchParams.get("sig") !== SIGNATURE || log === undefined) return new Response(null, { status: 403 });
    if (method === "HEAD") return new Response(null, { status: 200, headers: { "content-length": String(log.length) } });
    const start = /^bytes=(\d+)-$/.exec(headers.get("range") ?? "")?.[1];
    if (start === undefined) return new Response(new Uint8Array(log), { status: 200 });
    if (Number(start) >= log.length) return new Response(null, { status: 416 });
    return new Response(new Uint8Array(log.subarray(Number(start))), { status: 206, headers: { "content-range": `bytes ${start}-${log.length - 1}/${log.length}` } });
  }

  /** @param {string} input @param {RequestInit} init */
  async function handle(input, init) {
    const url = new URL(input);
    if (url.origin !== "https://api.github.com") {
      assert.equal(init.redirect, "manual", "pengalihan tidak boleh diikuti");
      assert.ok(init.signal instanceof AbortSignal, "tanpa batas waktu");
      return download(url, init.method ?? "GET", new Headers(init.headers));
    }
    assert.equal(init.redirect, "manual", "pengalihan tidak boleh diikuti");
    assert.ok(init.signal instanceof AbortSignal, "tanpa batas waktu");
    const headers = new Headers(init.headers);
    assert.equal(headers.get("x-github-api-version"), "2022-11-28");
    assert.ok(headers.get("user-agent"), "GitHub menolak permintaan tanpa User-Agent");
    /** @type {FakeRequest} */
    const request = {
      method: init.method ?? "GET",
      path: url.pathname,
      query: Object.fromEntries(url.searchParams),
      body: typeof init.body === "string" ? JSON.parse(init.body) : null,
      auth: headers.get("authorization")?.replace(/^Bearer /, "") ?? null,
    };
    github.requests.push(request);
    const response = github.hook(request) ?? route(request);
    if (!response.headers.has("date")) response.headers.set("date", now().toUTCString());
    return response;
  }

  return Object.assign(github, { newCode, contents });
}
