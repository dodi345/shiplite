// @ts-check
// Klien S3 minimal (AWS Signature V4) untuk Cloudflare R2: put, get (utuh atau sebagian), list, delete, and upload and
// download as a stream for what is too large for the memory of the server.
// Tanpa dependency. Path-style: https://<akun>.r2.cloudflarestorage.com/<bucket>/<key>.
// Secret tidak pernah masuk pesan error.
import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import https from "node:https";
import { pipeline } from "node:stream/promises";

/** @typedef {Partial<Record<string, string>>} Env */

/** The proxy fetch uses for this address when it follows the environment: for https also that of http. @param {boolean} isSecure @param {Env} env */
const proxyOf = (isSecure, env) => (isSecure && (env.https_proxy || env.HTTPS_PROXY)) || env.http_proxy || env.HTTP_PROXY;

/** Is this address in NO_PROXY? As fetch reads it: names, with a "." or "*" in front for all that end so, and a port. @param {URL} url @param {Env} env */
const isWithoutProxy = (url, env) =>
  (env.no_proxy ?? env.NO_PROXY ?? "").split(/[,\s]+/).some((entry) => {
    const [, name = "", port] = /^(.*?)(?::(\d+))?$/.exec(entry.toLowerCase()) ?? [];
    if (name === "" || (port !== undefined && port !== (url.port || (url.protocol === "https:" ? "443" : "80")))) return false;
    return /^[.*]/.test(name) ? url.hostname.endsWith(name.replace("*", "")) : url.hostname === name;
  });

export class S3Error extends Error {
  /**
   * @param {string} message
   * @param {number} status
   * @param {string | null} code
   */
  constructor(message, status, code) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

/**
 * @typedef {object} S3Config
 * @property {string} endpoint mis. https://<account-id>.r2.cloudflarestorage.com
 * @property {string} bucket
 * @property {string} accessKeyId
 * @property {string} secretAccessKey
 * @property {string} [region] R2: "auto"
 */

/** All parts but the last have this size: R2 requires them to be equal. Larger ones would only take more memory. */
const PART_BYTES = 8 * 1024 * 1024;
/** What S3 allows for one object. */
const MAX_PARTS = 10_000;
/** How often one part is sent, and the first pause between two attempts; every next one is three times as long. */
const ATTEMPTS = 5;
const FIRST_PAUSE_MS = 1000;
/** For making a connection, TLS and a proxy included; the same as in fetch. */
const CONNECT_MS = 10_000;

/** @param {string | Buffer} data */
const sha256 = (data) => crypto.createHash("sha256").update(data).digest("hex");
/**
 * @param {string | Buffer} key
 * @param {string} data
 */
const hmac = (key, data) => crypto.createHmac("sha256", key).update(data).digest();

/** URI encode ala AWS: semua kecuali A-Z a-z 0-9 - _ . ~ (dan "/" untuk path). */
export function awsEncode(/** @type {string} */ value, keepSlash = false) {
  return Array.from(Buffer.from(value, "utf8"))
    .map((byte) => {
      const ch = String.fromCharCode(byte);
      if (/[A-Za-z0-9\-_.~]/.test(ch) || (keepSlash && ch === "/")) return ch;
      return `%${byte.toString(16).toUpperCase().padStart(2, "0")}`;
    })
    .join("");
}

/** @param {Date} date */
const amzDate = (date) => date.toISOString().replace(/[-:]/g, "").replace(/\.\d{3}/, "");

/**
 * Tanda tangan SigV4 untuk satu permintaan.
 * @param {{ method: string, host: string, path: string, query: Record<string, string>, headers: Record<string, string>, payloadHash: string, accessKeyId: string, secretAccessKey: string, region: string, service?: string, date: Date }} req
 * @returns {Record<string, string>} header yang harus dikirim (termasuk Authorization)
 */
export function signV4(req) {
  const service = req.service ?? "s3";
  const stamp = amzDate(req.date);
  const day = stamp.slice(0, 8);
  /** @type {Record<string, string>} */
  const headers = {
    ...Object.fromEntries(Object.entries(req.headers).map(([k, v]) => [k.toLowerCase(), v.trim()])),
    host: req.host,
    "x-amz-content-sha256": req.payloadHash,
    "x-amz-date": stamp,
  };
  const names = Object.keys(headers).sort();
  const canonicalHeaders = names.map((n) => `${n}:${headers[n]}\n`).join("");
  const signedHeaders = names.join(";");
  const canonicalQuery = Object.keys(req.query)
    .sort()
    .map((k) => `${awsEncode(k)}=${awsEncode(req.query[k] ?? "")}`)
    .join("&");
  const canonicalRequest = [req.method, req.path, canonicalQuery, canonicalHeaders, signedHeaders, req.payloadHash].join("\n");
  const scope = `${day}/${req.region}/${service}/aws4_request`;
  const stringToSign = ["AWS4-HMAC-SHA256", stamp, scope, sha256(canonicalRequest)].join("\n");
  const signingKey = hmac(hmac(hmac(hmac(`AWS4${req.secretAccessKey}`, day), req.region), service), "aws4_request");
  const signature = crypto.createHmac("sha256", signingKey).update(stringToSign).digest("hex");
  return {
    ...headers,
    authorization: `AWS4-HMAC-SHA256 Credential=${req.accessKeyId}/${scope}, SignedHeaders=${signedHeaders}, Signature=${signature}`,
  };
}

/** @param {string} xml @param {string} tag */
const xmlValue = (xml, tag) => {
  const m = new RegExp(`<${tag}>([\\s\\S]*?)</${tag}>`).exec(xml);
  return m ? decodeXml(/** @type {string} */ (m[1])) : null;
};
/** @param {string} text */
const decodeXml = (text) =>
  text.replace(/&(lt|gt|amp|quot|apos|#\d+|#x[0-9a-fA-F]+);/g, (_, e) =>
    e === "lt" ? "<" : e === "gt" ? ">" : e === "amp" ? "&" : e === "quot" ? '"' : e === "apos" ? "'" : String.fromCodePoint(e[1] === "x" ? Number.parseInt(e.slice(2), 16) : Number(e.slice(1))),
  );

/** @param {string} text */
const encodeXml = (text) => text.replace(/[&<>"]/g, (ch) => (ch === "&" ? "&amp;" : ch === "<" ? "&lt;" : ch === ">" ? "&gt;" : "&quot;"));

/** Failures that say nothing about the next attempt: no connection, the storage is busy, or the part was damaged on the way. @param {unknown} error */
const isPassing = (error) => error instanceof S3Error && (error.status === 0 || error.status === 200 || error.status === 429 || error.status >= 500 || error.code === "BadDigest" || error.code === "RequestTimeout");

/**
 * @param {S3Config} config
 * @param {{ fetch?: typeof fetch, now?: () => Date, timeoutMs?: number, connectMs?: number, sleep?: (ms: number) => Promise<unknown>, maxParts?: number }} [deps]
 *   timeoutMs: of a whole request, and of a streamed one the longest silence; connectMs, maxParts: other limits, for tests
 */
export function createS3(config, deps = {}) {
  const fetchFn = deps.fetch ?? fetch;
  const now = deps.now ?? (() => new Date());
  const timeoutMs = deps.timeoutMs ?? 120_000;
  const connectMs = deps.connectMs ?? CONNECT_MS;
  const maxParts = deps.maxParts ?? MAX_PARTS;
  const sleep = deps.sleep ?? ((ms) => new Promise((resolve) => setTimeout(resolve, ms)));
  const endpoint = new URL(config.endpoint);
  const isSecure = endpoint.protocol === "https:";
  const region = config.region ?? "auto";
  const secrets = [config.secretAccessKey, awsEncode(config.secretAccessKey)];

  /** @param {string} message */
  const hide = (message) => secrets.reduce((m, s) => (s ? m.split(s).join("<rahasia>") : m), message);

  /** Koneksi gagal atau putus, juga di tengah isi jawaban. @param {unknown} error */
  const unreachable = (error) => new S3Error(`Penyimpanan tidak dapat dihubungi: ${hide(reasonOf(error))}`, 0, null);

  /** A server with several addresses, none of which answers: only the code tells why. @param {unknown} error */
  const reasonOf = (error) => (error instanceof Error ? error.message || String(/** @type {NodeJS.ErrnoException} */ (error).code ?? error.name) : String(error));

  /** The storage said no. @param {string} method @param {number} status @param {string} text its answer */
  function refusal(method, status, text) {
    const rawCode = xmlValue(text, "Code");
    const code = rawCode === null ? null : hide(rawCode);
    const message = xmlValue(text, "Message");
    return new S3Error(`Penyimpanan menolak ${method} (${status}${code ? ` ${code}` : ""})${message ? `: ${hide(message)}` : ""}`, status, code);
  }

  /** @typedef {{ query?: Record<string, string>, body?: Buffer, headers?: Record<string, string> }} RequestOptions */

  /**
   * Address and signed headers of one request.
   * @param {string} method
   * @param {string} key "" = bucket
   * @param {RequestOptions} opts
   * @param {Buffer} body
   */
  function sign(method, key, opts, body) {
    const path = `/${awsEncode(config.bucket)}${key ? `/${awsEncode(key, true)}` : ""}`;
    const query = opts.query ?? {};
    const signed = signV4({
      method,
      host: endpoint.host,
      path,
      query,
      headers: opts.headers ?? {},
      payloadHash: sha256(body),
      accessKeyId: config.accessKeyId,
      secretAccessKey: config.secretAccessKey,
      region,
      date: now(),
    });
    const search = Object.keys(query)
      .sort()
      .map((k) => `${awsEncode(k)}=${awsEncode(query[k] ?? "")}`)
      .join("&");
    const { host: _host, ...headers } = signed;
    return { url: `${endpoint.origin}${path}${search ? `?${search}` : ""}`, headers: { ...headers, "user-agent": "shiplite" } };
  }

  /**
   * One small request.
   * @param {string} method
   * @param {string} key "" = bucket
   * @param {RequestOptions} [opts]
   */
  async function request(method, key, opts = {}) {
    const body = opts.body ?? Buffer.alloc(0);
    const { url, headers } = sign(method, key, opts, body);
    let res;
    try {
      res = await fetchFn(url, {
        method,
        headers,
        body: method === "PUT" ? new Uint8Array(body) : undefined,
        signal: AbortSignal.timeout(timeoutMs),
      });
    } catch (error) {
      throw unreachable(error);
    }
    if (!res.ok) throw refusal(method, res.status, await res.text().catch(() => ""));
    return res;
  }

  /**
   * Run fn with one connection, which its requests use one after the other. fetch is not used for what can be large: it
   * copies every body it sends. The proxy is the one fetch uses, which Node tells by what it gave its own agent.
   * @template T
   * @param {(agent: http.Agent) => Promise<T>} fn
   * @returns {Promise<T>}
   */
  async function withConnection(fn) {
    const { proxyEnv } = /** @type {{ options: http.AgentOptions }} */ (/** @type {unknown} */ ((isSecure ? https : http).globalAgent)).options;
    if (proxyEnv === undefined && process.env.NODE_USE_ENV_PROXY === "1" && proxyOf(isSecure, process.env) && !isWithoutProxy(endpoint, process.env)) {
      throw new S3Error(`Node.js ${process.version} tidak dapat memakai proxy untuk cadangan; perbarui Node.js ke 24.5 atau yang lebih baru`, 0, null);
    }
    const agent = new (isSecure ? https : http).Agent({ keepAlive: true, maxSockets: 1, proxyEnv: proxyEnv && { ...proxyEnv, [isSecure ? "https_proxy" : "http_proxy"]: proxyOf(isSecure, proxyEnv) } });
    try {
      return await fn(agent);
    } finally {
      agent.destroy();
    }
  }

  /** The body of an answer; a connection that ends too early is an S3Error. @param {http.IncomingMessage} res */
  async function* bodyOf(res) {
    try {
      yield* /** @type {AsyncIterable<Buffer>} */ (res);
    } catch (error) {
      throw unreachable(error);
    }
  }
  /** @param {http.IncomingMessage} res */
  async function textOf(res) {
    /** @type {Buffer[]} */
    const chunks = [];
    for await (const chunk of bodyOf(res)) chunks.push(chunk);
    return Buffer.concat(chunks).toString("utf8");
  }

  /**
   * One request on a connection of withConnection. The body of a good answer is for the caller, and must be read.
   * @param {http.Agent} agent
   * @param {string} method
   * @param {string} key
   * @param {RequestOptions} [opts]
   * @returns {Promise<http.IncomingMessage>}
   */
  async function send(agent, method, key, opts = {}) {
    const body = opts.body ?? Buffer.alloc(0);
    const { url, headers } = sign(method, key, opts, body);
    // timeout: a proxy that does not answer is only given up by the agent itself. It holds until setTimeout below.
    const req = (isSecure ? https : http).request(url, { agent, method, timeout: connectMs, headers: method === "GET" || method === "HEAD" ? headers : { ...headers, "content-length": String(body.length) } });
    const seconds = (/** @type {number} */ ms) => `${String(ms / 1000).replace(".", ",")} detik`;
    let isConnected = false;
    /** Why we gave up, in our own words. @type {Error | null} */
    let late = null;
    const giveUp = () => {
      late ??= new Error(isConnected ? `tidak ada jawaban selama ${seconds(timeoutMs)}` : `tidak tersambung dalam ${seconds(connectMs)}`);
      return late;
    };
    // The silence of a socket only counts once it is connected.
    const connecting = setTimeout(() => req.destroy(giveUp()), connectMs);
    const connected = () => {
      isConnected = true;
      clearTimeout(connecting);
    };
    req.on("socket", (socket) => {
      const isWaiting = socket.connecting || /** @type {{ secureConnecting?: boolean }} */ (socket).secureConnecting === true;
      if (isWaiting) socket.once(isSecure ? "secureConnect" : "connect", connected);
      else connected();
    });
    req.on("close", () => clearTimeout(connecting));
    /** @type {http.IncomingMessage} */
    const res = await new Promise((resolve, reject) => {
      /** @type {http.IncomingMessage | null} */
      let answer = null;
      req.on("error", (error) => reject(unreachable(late ?? error)));
      req.on("response", (head) => resolve((answer = head)));
      req.setTimeout(timeoutMs, () => (answer ?? req).destroy(giveUp()));
      req.end(body);
    });
    const status = res.statusCode ?? 0;
    if (status >= 200 && status < 300) return res;
    const text = await textOf(res).catch(() => "");
    // An answer before all was sent: nobody reads the rest, so the next request must not wait for this connection.
    if (!req.writableFinished) req.destroy();
    throw refusal(method, status, text);
  }

  /** Try again after a passing failure. In the end the first error is thrown: the later ones often only follow from it. @template T @param {() => Promise<T>} fn @returns {Promise<T>} */
  async function persist(fn) {
    /** @type {unknown} */
    let first;
    for (let attempt = 1; ; attempt += 1) {
      try {
        return await fn();
      } catch (error) {
        first ??= error;
        if (attempt === ATTEMPTS || !isPassing(error)) throw first;
      }
      await sleep(FIRST_PAUSE_MS * 3 ** (attempt - 1));
    }
  }

  /** Size of an object. @param {http.Agent} agent @param {string} key */
  async function sizeOf(agent, key) {
    const res = await send(agent, "HEAD", key);
    await textOf(res);
    return Number(res.headers["content-length"]);
  }

  /** @param {Buffer} body */
  const md5Of = (body) => crypto.createHash("md5").update(body).digest("base64");

  return {
    /**
     * Upload an object of any size. Only one part of it is in memory. When the source or the storage fails, what was sent
     * is thrown away, and there is no object.
     * @param {string} key
     * @param {AsyncIterable<Buffer>} source
     * @returns {Promise<{ bytes: number }>}
     */
    async uploadStream(key, source) {
      const part = Buffer.allocUnsafeSlow(PART_BYTES);
      let used = 0;
      let bytes = 0;
      /** @type {string | null} */
      let uploadId = null;
      /** @type {string[]} */
      const etags = [];

      /** @param {http.Agent} agent */
      const sendPart = async (agent) => {
        if (etags.length === maxParts) throw new S3Error(`berkas melebihi batas penyimpanan: ${maxParts} bagian dari 8 MB`, 0, null);
        uploadId ??= await persist(async () => {
          const id = xmlValue(await textOf(await send(agent, "POST", key, { query: { uploads: "" }, headers: { "content-type": "application/octet-stream" } })), "UploadId");
          if (!id) throw new S3Error("Penyimpanan tidak memberi nomor unggahan", 200, null);
          return id;
        });
        const body = part.subarray(0, used);
        const query = { partNumber: String(etags.length + 1), uploadId };
        etags.push(
          await persist(async () => {
            const res = await send(agent, "PUT", key, { query, body, headers: { "content-md5": md5Of(body) } });
            await textOf(res);
            if (!res.headers.etag) throw new S3Error("Penyimpanan tidak memberi tanda terima (ETag) untuk satu bagian", 200, null);
            return res.headers.etag;
          }),
        );
        used = 0;
      };

      /** @param {http.Agent} agent @param {string} id */
      const complete = async (agent, id) => {
        const parts = etags.map((etag, i) => `<Part><PartNumber>${i + 1}</PartNumber><ETag>${encodeXml(etag)}</ETag></Part>`).join("");
        const body = Buffer.from(`<CompleteMultipartUpload xmlns="http://s3.amazonaws.com/doc/2006-03-01/">${parts}</CompleteMultipartUpload>`);
        let isRepeated = false;
        await persist(async () => {
          try {
            // S3 answers 200 before it is done, so only the text tells whether it worked.
            const text = await textOf(await send(agent, "POST", key, { query: { uploadId: id }, body, headers: { "content-type": "application/xml" } }));
            if (!/<CompleteMultipartUploadResult[\s>]/.test(text)) throw refusal("POST", 200, text);
          } catch (error) {
            // The attempt before may have worked, and only its answer was lost.
            if (isRepeated && error instanceof S3Error && error.code === "NoSuchUpload" && (await sizeOf(agent, key)) === bytes) return;
            isRepeated = true;
            throw error;
          }
        });
      };

      try {
        await withConnection(async (agent) => {
          for await (const chunk of source) {
            for (let rest = chunk; rest.length > 0; ) {
              // Only when there is more: a small object goes in one request, and the last part is never empty.
              if (used === part.length) await sendPart(agent);
              const size = rest.copy(part, used);
              used += size;
              bytes += size;
              rest = rest.subarray(size);
            }
          }
          if (uploadId === null) {
            const body = part.subarray(0, used);
            await persist(async () => textOf(await send(agent, "PUT", key, { body, headers: { "content-type": "application/octet-stream", "content-md5": md5Of(body) } })));
            return;
          }
          await sendPart(agent);
          await complete(agent, uploadId);
        });
      } catch (error) {
        // Once, on a connection of its own. What stays behind is found by abortUploads.
        const id = uploadId;
        if (id !== null) await withConnection(async (agent) => textOf(await send(agent, "DELETE", key, { query: { uploadId: id } }))).catch(() => {});
        throw error;
      }
      return { bytes };
    },

    /**
     * Download an object of any size to a new file that only its owner can read. No file stays behind after a failure.
     * @param {string} key
     * @param {string} file
     */
    async downloadTo(key, file) {
      await withConnection(async (agent) => {
        const res = await send(agent, "GET", key);
        if (res.statusCode !== 200) throw new S3Error(`Penyimpanan menjawab GET dengan status ${res.statusCode}`, res.statusCode ?? 0, null);
        const fd = fs.openSync(file, "wx", 0o600);
        try {
          await pipeline(bodyOf(res), fs.createWriteStream(file, { fd }));
        } catch (error) {
          fs.rmSync(file, { force: true });
          throw error;
        }
      });
    },

    /**
     * Throw away uploads that were never finished, for example of a process that was killed. Listings of objects do not
     * show them, but the provider does charge for their size.
     * @param {string} prefix
     * @param {number} olderThanMs younger ones can still be going on
     * @param {(key: string) => boolean} [isOurs] others in the same bucket may use the same prefix
     * @returns {Promise<number>} how many
     * @throws {S3Error} the first refusal, after all others were tried
     */
    async abortUploads(prefix, olderThanMs, isOurs = () => true) {
      const before = now().getTime() - olderThanMs;
      /** @type {{ key: string, uploadId: string }[]} */
      const old = [];
      /** @type {Record<string, string>} */
      let marker = {};
      for (let page = 0; page < 100; page += 1) {
        const res = await request("GET", "", { query: { uploads: "", prefix, "max-uploads": "1000", ...marker } });
        const xml = await res.text().catch((error) => {
          throw unreachable(error);
        });
        for (const [, block = ""] of xml.matchAll(/<Upload>([\s\S]*?)<\/Upload>/g)) {
          const key = xmlValue(block, "Key") ?? "";
          const uploadId = xmlValue(block, "UploadId");
          // A date that cannot be read is never older.
          if (uploadId && key.startsWith(prefix) && isOurs(key) && Date.parse(xmlValue(block, "Initiated") ?? "") < before) old.push({ key, uploadId });
        }
        const [nextKey, nextId] = [xmlValue(xml, "NextKeyMarker"), xmlValue(xml, "NextUploadIdMarker")];
        if (xmlValue(xml, "IsTruncated") !== "true" || !nextKey) break;
        marker = { "key-marker": nextKey, ...(nextId ? { "upload-id-marker": nextId } : {}) };
      }
      let count = 0;
      /** @type {unknown} */
      let refused = null;
      for (const { key, uploadId } of old) {
        try {
          await request("DELETE", key, { query: { uploadId } });
          count += 1;
        } catch (error) {
          if (!(error instanceof S3Error && error.code === "NoSuchUpload")) refused ??= error;
        }
      }
      if (refused !== null) throw refused;
      return count;
    },

    /**
     * Unggah satu objek. Content-MD5 membuat R2 menolak isi yang rusak di jalan.
     * @param {string} key
     * @param {Buffer} body
     * @param {string} [contentType]
     */
    async putObject(key, body, contentType = "application/octet-stream") {
      await request("PUT", key, { body, headers: { "content-type": contentType, "content-md5": md5Of(body) } });
    },

    /** @param {string} key */
    async getObject(key) {
      const res = await request("GET", key);
      try {
        return Buffer.from(await res.arrayBuffer());
      } catch (error) {
        throw unreachable(error);
      }
    },

    /**
     * Byte start..end (inklusif) dari satu objek; lebih pendek kalau objeknya habis. Server yang mengabaikan Range
     * menjawab 200 dengan seluruh isi: dibaca seperlunya saja, sisanya dibatalkan.
     * @param {string} key
     * @param {number} start
     * @param {number} end
     */
    async getRange(key, start, end) {
      const res = await request("GET", key, { headers: { range: `bytes=${start}-${end}` } });
      if (res.status !== 200 && res.status !== 206) {
        await res.body?.cancel();
        throw new S3Error(`Penyimpanan menjawab GET sebagian dengan status ${res.status}`, res.status, null);
      }
      let skip = res.status === 200 ? start : 0;
      let left = end - start + 1;
      /** @type {Uint8Array[]} */
      const parts = [];
      try {
        // break membatalkan aliran.
        for await (const chunk of res.body ?? []) {
          const part = chunk.subarray(skip, skip + left);
          skip = Math.max(0, skip - chunk.length);
          left -= part.length;
          parts.push(part);
          if (left <= 0) break;
        }
      } catch (error) {
        throw unreachable(error);
      }
      return Buffer.concat(parts);
    },

    /** @param {string} key */
    async deleteObject(key) {
      await request("DELETE", key);
    },

    /** Buat bucket (hanya dipakai test dengan MinIO; di R2 bucket dibuat dari dashboard). */
    async createBucket() {
      await request("PUT", "");
    },

    /**
     * Semua objek dengan awalan ini (mengikuti halaman ListObjectsV2).
     * @param {string} prefix
     * @returns {Promise<{ key: string, size: number, lastModified: string }[]>}
     */
    async listObjects(prefix) {
      /** @type {{ key: string, size: number, lastModified: string }[]} */
      const out = [];
      /** @type {string | null} */
      let token = null;
      for (let page = 0; page < 100; page += 1) {
        /** @type {Record<string, string>} */
        const query = { "list-type": "2", prefix, "max-keys": "1000" };
        if (token) query["continuation-token"] = token;
        const res = await request("GET", "", { query });
        const xml = await res.text().catch((error) => {
          throw unreachable(error);
        });
        for (const m of xml.matchAll(/<Contents>([\s\S]*?)<\/Contents>/g)) {
          const block = /** @type {string} */ (m[1]);
          out.push({
            key: xmlValue(block, "Key") ?? "",
            size: Number(xmlValue(block, "Size") ?? 0),
            lastModified: xmlValue(block, "LastModified") ?? "",
          });
        }
        token = xmlValue(xml, "IsTruncated") === "true" ? xmlValue(xml, "NextContinuationToken") : null;
        if (!token) break;
      }
      return out;
    },
  };
}

/** @typedef {ReturnType<typeof createS3>} S3Client */
