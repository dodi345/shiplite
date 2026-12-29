// @ts-check
// Thin client for the GitHub API, for the user's own GitHub App: App JWT, installation token, and error translation.
//
// The App key, JWTs, tokens and one-time codes exist only in memory and in headers (the code: in the path), and are
// masked in every error message. GitHub's answers are not trusted: size, type and shape are checked. Redirects are
// never followed, and addresses from GitHub's answers (e.g. the next page) are never opened. One exception, for the log
// of a job (jobLog): GitHub keeps it in other storage and answers with a signed address. Only a host of that storage is
// opened, once, without the token, and with a limit on time and size. Whoever has that address can read the log, so it
// never appears in an error or a log.
//
// The API address can only be replaced through the SHIPLITE_GITHUB_API environment variable, for container tests with a
// fake GitHub. Only root can set it, in the shiplite-admin@.service unit (systemctl edit) or in a root shell; its value
// never comes from an agent request, and it must be https, or http to this server itself. lib/jobs.js passes it on to
// the job units that use GitHub.
import crypto from "node:crypto";
import { DeployError } from "./errors.js";

const API_URL = "https://api.github.com";
export const API_ENV = "SHIPLITE_GITHUB_API";
const API_VERSION = "2022-11-28";
const TIMEOUT_MS = 15_000;
const MAX_ANSWER_BYTES = 10 * 1024 * 1024;
const MAX_DETAIL = 200;
/** GitHub: exp is at most 10 minutes. iat is backdated because the server's clock may be slightly fast. */
const JWT_BACKDATE_S = 60;
const JWT_LIFETIME_S = 540;
const PAGE_SIZE = 100;
/** Only the end of a job's log is read: that is where a failure is. */
export const MAX_LOG_BYTES = 512 * 1024;
/** Where GitHub keeps logs (44 of 44 measured on 2026-12-25). The names of these accounts have at most 24 characters. */
const LOG_HOST_RE = /^productionresultssa\d{1,5}\.blob\.core\.windows\.net$/;

const UNSAFE_RE = /[\p{Cc}\p{Cf}\p{Cs}\p{Zl}\p{Zp}]+/gu;
/** PEM keys, GitHub tokens and JWTs that the caller does not know about. */
const SECRET_RE = /-----BEGIN.*|\b(?:gh[a-z]|github_pat)_[\w.-]+|\beyJ[\w-]+\.[\w-]+\.[\w-]+/g;
const LOGIN_RE = /^[a-z\d][a-z\d_-]{0,99}$/i;
const SLUG_RE = /^[a-z\d_][a-z\d_-]{0,99}$/;
const FULL_NAME_RE = /^[a-z\d][a-z\d_-]{0,99}\/[\w.-]{1,100}$/i;
const TOKEN_RE = /^[!-~]{1,4096}$/;

/** @typedef {"unauthorized" | "forbidden" | "not_found" | "rate_limited" | "network" | "suspended" | "other"} GithubErrorCode */
/** @typedef {Record<string, "read" | "write">} Permissions */
/** @typedef {{ id: number, slug: string, name: string, url: string, owner: string, ownerId: number | null, organization: boolean, privateKey: string }} GithubApp owner: account name when the App was created */
/** @typedef {{ id: number, suspended: boolean, accountId: number | null, login: string }} Installation */
/** @typedef {{ id: number, fullName: string, private: boolean, pushedAt: string | null }} GithubRepo */

/** Its message may be shown: it is cleaned and holds no secrets. */
export class GithubError extends DeployError {
  /**
   * @param {string} message
   * @param {GithubErrorCode} code
   * @param {number} [status] HTTP status; 0 = no answer
   */
  constructor(message, code, status = 0) {
    super(message);
    this.name = "GithubError";
    this.code = code;
    this.status = status;
  }
}

/** One line without control or invisible characters. @param {string} text */
export const oneLine = (text) => text.replace(UNSAFE_RE, " ").replace(/\s+/g, " ").trim();

/** Outside text for an error message; masked before cutting, so no piece of a secret slips through. @param {unknown} text @param {string[]} secrets */
function safeText(text, secrets) {
  if (typeof text !== "string") return "";
  const hidden = secrets.reduce((out, secret) => out.replaceAll(secret, "<rahasia>"), oneLine(text)).replace(SECRET_RE, "<rahasia>");
  return hidden.length > MAX_DETAIL ? `${hidden.slice(0, MAX_DETAIL).toWellFormed()}…` : hidden;
}

/** @param {string} what */
export const unknownAnswer = (what) => new GithubError(`jawaban GitHub tidak dikenal (${what})`, "other");

/** @param {number} [status] */
export const suspendedError = (status) => new GithubError("GitHub App ditangguhkan; aktifkan kembali di pengaturan GitHub", "suspended", status);

/** An ID on GitHub. @param {unknown} value @returns {value is number} */
export const isId = (value) => Number.isSafeInteger(value) && /** @type {number} */ (value) > 0;

/** A link on https://github.com; anything else is refused. @param {unknown} value @returns {string} */
export function githubUrl(value) {
  const url = typeof value === "string" && value.length <= 500 ? URL.parse(value) : null;
  if (url?.origin !== "https://github.com" || url.username !== "" || url.password !== "") throw unknownAnswer("alamat");
  return url.href;
}

/** @param {unknown} pem */
function isAppKey(pem) {
  if (typeof pem !== "string" || pem.length > 16_384) return false;
  try {
    const key = crypto.createPrivateKey(pem);
    return key.asymmetricKeyType === "rsa" && (key.asymmetricKeyDetails?.modulusLength ?? 0) >= 2048;
  } catch {
    return false;
  }
}

/**
 * A GitHub App of valid shape, from GitHub's answer or from github.json.
 * @param {any} raw
 * @returns {GithubApp}
 */
export function checkApp(raw) {
  const { id, slug, owner, ownerId = null, organization, privateKey } = raw ?? {};
  const name = typeof raw?.name === "string" ? oneLine(raw.name) : "";
  if (!isId(id)) throw unknownAnswer("ID App");
  if (typeof slug !== "string" || !SLUG_RE.test(slug)) throw unknownAnswer("slug App");
  if (name === "" || name.length > 100) throw unknownAnswer("nama App");
  if (typeof owner !== "string" || !LOGIN_RE.test(owner) || !(ownerId === null || isId(ownerId)) || typeof organization !== "boolean") throw unknownAnswer("pemilik App");
  if (!isAppKey(privateKey)) throw unknownAnswer("kunci App");
  return { id, slug, name, url: githubUrl(raw.url), owner, ownerId, organization, privateKey };
}

/** @param {any} raw @returns {GithubRepo} */
export function checkRepo(raw) {
  const { id, full_name: fullName, private: hidden, pushed_at: pushedAt = null } = raw ?? {};
  const pushed = typeof pushedAt === "string" ? Date.parse(pushedAt) : Number.NaN;
  if (!isId(id) || typeof fullName !== "string" || !FULL_NAME_RE.test(fullName) || typeof hidden !== "boolean" || (pushedAt !== null && Number.isNaN(pushed))) throw unknownAnswer("repositori");
  // Rewritten: Date.parse accepts extra text in parentheses.
  return { id, fullName, private: hidden, pushedAt: pushedAt === null ? null : new Date(pushed).toISOString() };
}

/** @param {string} text */
function checkApiUrl(text) {
  const url = URL.parse(text);
  const local = url?.protocol === "http:" && ["127.0.0.1", "localhost"].includes(url.hostname);
  if (url === null || !(url.protocol === "https:" || local) || url.username || url.password || url.search || url.hash) {
    throw new GithubError(`${API_ENV} harus alamat https, atau http ke server ini sendiri`, "other");
  }
  return url.href.replace(/\/+$/, "");
}

/** When the rate limit ends, if GitHub says so. @param {Headers} headers @param {Date} now */
function retryText(headers, now) {
  const after = Number(headers.get("retry-after") ?? Number.NaN);
  const reset = Number(headers.get("x-ratelimit-reset") ?? Number.NaN) - now.getTime() / 1000;
  const seconds = after > 0 ? after : reset;
  return seconds > 0 && seconds <= 86_400 ? `coba lagi dalam ${Math.ceil(seconds / 60)} menit` : "coba lagi nanti";
}

/** @param {Response} res @param {number} [max] */
async function readBody(res, max = MAX_ANSWER_BYTES) {
  /** @type {Uint8Array[]} */
  const chunks = [];
  let size = 0;
  for await (const chunk of /** @type {AsyncIterable<Uint8Array>} */ (/** @type {unknown} */ (res.body ?? []))) {
    size += chunk.length;
    if (size > max) throw new GithubError("jawaban GitHub terlalu besar", "other", res.status);
    chunks.push(chunk);
  }
  return Buffer.concat(chunks).toString("utf8");
}

/** @param {string} text @returns {any} undefined = not JSON */
function parseJson(text) {
  try {
    return JSON.parse(text);
  } catch {
    return undefined; // the original message holds a piece of the content
  }
}

/**
 * The address of a log, if it may be opened: https on the default port of GitHub's log storage. The host of the API
 * itself only when SHIPLITE_GITHUB_API replaced it, for the fake GitHub of the container tests.
 * @param {string | null} location
 * @param {string} base address of the API
 * @returns {string | null}
 */
function logAddress(location, base) {
  const url = location !== null && location.length <= 8192 ? URL.parse(location) : null;
  if (url === null || url.username !== "" || url.password !== "") return null;
  const storage = url.protocol === "https:" && url.port === "" && LOG_HOST_RE.test(url.hostname);
  return storage || (base !== API_URL && url.origin === new URL(base).origin) ? url.href : null;
}

/**
 * The last MAX_LOG_BYTES from the storage. A range counted from the end is not supported there, so the size comes first.
 * @param {typeof fetch} fetchFn
 * @param {string} address signed; from logAddress
 * @returns {Promise<string | null>} null = it will not be there later either
 * @throws {GithubError} it can be there later. Never with a message of fetch or of the storage: that could hold the address
 */
async function readLogEnd(fetchFn, address) {
  /** @type {Response} */
  let res;
  /** Not found, or in trouble now; other answers are final. @param {number} status */
  const checkLater = (status) => {
    if (status === 404) throw new GithubError("log build belum tersedia di GitHub", "not_found", status);
    if (status >= 500 || status === 429) throw new GithubError(`penyimpanan log GitHub sedang bermasalah (${status}); coba lagi nanti`, "other", status);
  };
  try {
    const signal = AbortSignal.timeout(TIMEOUT_MS);
    const send = (/** @type {string} */ method, /** @type {Record<string, string>} */ headers) =>
      fetchFn(address, { method, headers: { "user-agent": "shiplite", "accept-encoding": "identity", ...headers }, redirect: "manual", signal });
    const head = await send("HEAD", {});
    checkLater(head.status);
    const length = head.headers.get("content-length") ?? "";
    if (head.status !== 200 || !/^\d{1,15}$/.test(length)) return null;
    if (Number(length) === 0) return "";
    res = await send("GET", { range: `bytes=${Math.max(0, Number(length) - MAX_LOG_BYTES)}-` });
    if (res.status !== 206 && res.status !== 200) {
      await res.body?.cancel();
      checkLater(res.status);
      return null;
    }
  } catch (error) {
    if (error instanceof GithubError) throw error;
    throw new GithubError("penyimpanan log GitHub tidak dapat dihubungi", "network");
  }
  try {
    return await readBody(res, MAX_LOG_BYTES);
  } catch (error) {
    if (!(error instanceof GithubError)) throw new GithubError("penyimpanan log GitHub berhenti menjawab", "network");
    if (error.code === "other") return null; // above the limit
    throw error;
  }
}

/**
 * @param {{ fetch?: typeof fetch, now: () => Date, apiUrl?: string }} deps
 */
export function createGithub({ fetch: fetchFn = fetch, now, apiUrl = process.env[API_ENV] ?? API_URL }) {
  const base = checkApiUrl(apiUrl);

  /**
   * @param {string} method
   * @param {string} path starts with "/", already encoded, no query
   * @param {{ query?: Record<string, string>, body?: unknown, auth?: string, secrets?: string[], redirect?: boolean }} [opts]
   *   auth: JWT or token; secrets: other secrets to mask in error messages; redirect: the answer must be a redirect
   * @returns {Promise<any>} answer body; null = no body. With `redirect`: the address GitHub names, null = none
   * @throws {GithubError}
   */
  async function request(method, path, { query = {}, body, auth, secrets = [], redirect = false } = {}) {
    const url = URL.parse(`${base}${path}`);
    if (url === null || !/^\/(?!\/)[^?#]*$/.test(path) || url.href !== `${base}${path}`) throw new GithubError("path API GitHub tidak valid", "other");
    for (const [key, value] of Object.entries(query)) url.searchParams.set(key, value);
    const hidden = auth === undefined ? secrets : [auth, ...secrets];
    /** @type {Response} */
    let res;
    let text;
    try {
      res = await fetchFn(url.href, {
        method,
        headers: {
          accept: "application/vnd.github+json",
          "user-agent": "shiplite",
          "x-github-api-version": API_VERSION,
          ...(auth === undefined ? {} : { authorization: `Bearer ${auth}` }),
          ...(body === undefined ? {} : { "content-type": "application/json" }),
        },
        body: body === undefined ? undefined : JSON.stringify(body),
        redirect: "manual",
        signal: AbortSignal.timeout(TIMEOUT_MS),
      });
      text = await readBody(res);
    } catch (error) {
      if (error instanceof GithubError) throw error;
      const { name, message, cause } = /** @type {Error & { cause?: { code?: unknown } }} */ (error);
      if (name === "TimeoutError") throw new GithubError(`GitHub tidak menjawab dalam ${TIMEOUT_MS / 1000} detik`, "network");
      const reason = [message, cause?.code].filter((part) => typeof part === "string").join(", ");
      throw new GithubError(`GitHub tidak dapat dihubungi: ${safeText(reason, hidden)}`, "network");
    }
    const { status, headers } = res;
    if (redirect && status === 302) return headers.get("location");
    if (redirect && res.ok) throw unknownAnswer("pengalihan");
    const data = text === "" ? null : parseJson(text);
    if (res.ok) {
      if (data === undefined) throw new GithubError("jawaban GitHub tidak dapat dibaca", "other", status);
      return data;
    }
    if (status >= 300 && status < 400) throw new GithubError(`GitHub mengalihkan permintaan (${status})`, "other", status);
    if (status >= 500) throw new GithubError(`GitHub sedang bermasalah (${status}); coba lagi nanti`, "other", status);
    const detail = safeText(data?.message, hidden);
    const limited = status === 429 || (status === 403 && (headers.get("x-ratelimit-remaining") === "0" || headers.has("retry-after") || /rate limit/i.test(detail)));
    if (limited) throw new GithubError(`batas permintaan ke GitHub tercapai; ${retryText(headers, now())}`, "rate_limited", status);
    if (status === 403 && /suspended/i.test(detail)) throw suspendedError(status);
    /** @type {Record<number, GithubErrorCode>} */
    const codes = { 401: "unauthorized", 403: "forbidden", 404: "not_found" };
    const error = new GithubError(`GitHub menolak ${method} (${status})${detail === "" ? "" : `: ${detail}`}`, codes[status] ?? "other", status);
    // A wrong clock gets the JWT refused exactly like a deleted App.
    const skew = status === 401 ? (now().getTime() - Date.parse(headers.get("date") ?? "")) / 1000 : 0;
    if (Math.abs(skew) > JWT_BACKDATE_S) {
      const minutes = Math.round(Math.abs(skew) / 60);
      throw new GithubError(`jam server berbeda ${minutes} menit dari GitHub, sehingga permintaan ditolak; perbaiki: sudo timedatectl set-ntp true`, "other", status);
    }
    throw error;
  }

  return {
    /**
     * Exchange the one-time code of the manifest flow for the newly created App.
     * @param {string} code
     * @returns {Promise<GithubApp>}
     */
    async convertManifest(code) {
      let raw;
      try {
        raw = await request("POST", `/app-manifests/${encodeURIComponent(code)}/conversions`, { secrets: [code] });
      } catch (error) {
        if (!(error instanceof GithubError) || (error.code !== "not_found" && error.status !== 422)) throw error;
        throw new GithubError("kode dari GitHub sudah dipakai atau kedaluwarsa; mulai lagi dari Sambungan › GitHub", error.code, error.status);
      }
      // client_secret and webhook_secret are not used, so they are never carried along.
      const { id, slug, name, owner, html_url: url, pem } = raw ?? {};
      return checkApp({ id, slug, name, url, owner: owner?.login, ownerId: owner?.id, organization: owner?.type === "Organization", privateKey: pem });
    },

    /**
     * As the App. A JWT is made for each request.
     * @param {string} pem
     * @param {number} id
     */
    app(pem, id) {
      const jwt = () => {
        const seconds = Math.floor(now().getTime() / 1000);
        const encode = (/** @type {unknown} */ part) => Buffer.from(JSON.stringify(part)).toString("base64url");
        const claims = { iat: seconds - JWT_BACKDATE_S, exp: seconds + JWT_LIFETIME_S, iss: String(id) };
        const text = `${encode({ alg: "RS256", typ: "JWT" })}.${encode(claims)}`;
        return `${text}.${crypto.sign("sha256", Buffer.from(text), pem).toString("base64url")}`;
      };
      return {
        /**
         * Where the App is installed. It is created non-public, so only its owner's account has it: one page is enough.
         * The owner can make it public on GitHub: the caller must check the account.
         * @returns {Promise<Installation[]>}
         */
        async installations() {
          let raw;
          try {
            raw = await request("GET", "/app/installations", { query: { per_page: String(PAGE_SIZE) }, auth: jwt() });
          } catch (error) {
            if (!(error instanceof GithubError) || (error.code !== "unauthorized" && error.code !== "not_found")) throw error;
            throw new GithubError("GitHub App sudah dihapus di GitHub, atau kuncinya dicabut; putuskan lalu hubungkan lagi", error.code, error.status);
          }
          if (!Array.isArray(raw)) throw unknownAnswer("daftar pemasangan");
          return raw.map((item) => {
            if (!isId(item?.id)) throw unknownAnswer("pemasangan");
            const { id: accountId, login } = item.account ?? {}; // null or no login = not a user or organisation account
            return {
              id: item.id,
              suspended: (item.suspended_at ?? null) !== null,
              accountId: isId(accountId) ? accountId : null,
              login: typeof login === "string" ? login : "",
            };
          });
        },

        /**
         * Installation token (valid one hour) with only those permissions, for one repository or all that are allowed.
         * @param {number} installation
         * @param {Permissions} permissions
         * @param {number} [repoId]
         * @returns {Promise<string>}
         */
        async token(installation, permissions, repoId) {
          const body = { ...(repoId === undefined ? {} : { repository_ids: [repoId] }), permissions };
          let raw;
          try {
            raw = await request("POST", `/app/installations/${installation}/access_tokens`, { body, auth: jwt() });
          } catch (error) {
            if (!(error instanceof GithubError)) throw error;
            const { code, status } = error;
            if (code === "not_found") throw new GithubError("GitHub App tidak lagi terpasang di akun GitHub", "other", status);
            if (status !== 422) throw error;
            if (/permission/i.test(error.message)) throw new GithubError("GitHub App belum mendapat semua izin yang diperlukan; periksa izinnya di GitHub", "forbidden", status);
            throw new GithubError("repositori tidak ada, atau belum diizinkan untuk GitHub App", "not_found", status);
          }
          if (typeof raw?.token !== "string" || !TOKEN_RE.test(raw.token)) throw unknownAnswer("token");
          if (repoId !== undefined && !(Array.isArray(raw.repositories) && raw.repositories.length === 1 && raw.repositories[0]?.id === repoId)) {
            throw unknownAnswer("repositori token");
          }
          return raw.token;
        },
      };
    },

    /** With an installation token. @param {string} token */
    installation(token) {
      return {
        /**
         * @param {string} method
         * @param {string} path starts with "/", already encoded, no query
         * @param {{ query?: Record<string, string>, body?: unknown, secrets?: string[] }} [opts]
         */
        request: (method, path, opts = {}) => request(method, path, { ...opts, auth: token }),

        /**
         * The end of the log of one job.
         * @param {string} path of the log, like the path of request
         * @returns {Promise<string | null>} null = the log cannot be opened: deleted, or GitHub sends it from an unknown address
         * @throws {GithubError} GitHub or its storage refuses, limits or cannot be reached now, or does not have the log
         *   ("not_found"), which is also so just after the job ended
         */
        async jobLog(path) {
          let location;
          try {
            location = await request("GET", path, { auth: token, redirect: true });
          } catch (error) {
            const isFinal = error instanceof GithubError && (error.code === "forbidden" || (error.code === "other" && error.status < 500 && error.status !== 401));
            if (isFinal) return null; // 401 with this code: the clock of this server is wrong
            throw error;
          }
          const address = logAddress(location, base);
          return address === null ? null : readLogEnd(fetchFn, address);
        },

        /** Number of allowed repositories. @returns {Promise<number>} */
        async countRepos() {
          const raw = await request("GET", "/installation/repositories", { query: { per_page: "1" }, auth: token });
          if (!Number.isSafeInteger(raw?.total_count) || raw.total_count < 0) throw unknownAnswer("jumlah repositori");
          return raw.total_count;
        },

        /** @param {number} max @returns {Promise<GithubRepo[]>} */
        async listRepos(max) {
          /** @type {Map<number, GithubRepo>} a list that changes between two pages can repeat entries */
          const repos = new Map();
          for (let page = 1; (page - 1) * PAGE_SIZE < max; page += 1) {
            const raw = await request("GET", "/installation/repositories", { query: { per_page: String(PAGE_SIZE), page: String(page) }, auth: token });
            if (!Array.isArray(raw?.repositories)) throw unknownAnswer("daftar repositori");
            for (const repo of raw.repositories.map(checkRepo)) repos.set(repo.id, repo);
            if (raw.repositories.length < PAGE_SIZE || page * PAGE_SIZE >= raw.total_count) break;
          }
          return [...repos.values()].slice(0, max);
        },
      };
    },
  };
}

/** @typedef {ReturnType<ReturnType<typeof createGithub>["installation"]>} RepoClient */
