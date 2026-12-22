// @ts-check
// Quick tunnel cloudflared untuk panel. Alamatnya tidak disimpan: selalu dibaca dari server
// metrics cloudflared, karena tiap proses baru mendapat hostname baru.
import fs from "node:fs";
import path from "node:path";
import { must } from "./system.js";

/** @typedef {import("./system.js").System} System */
/** @typedef {import("./system.js").PlatformPaths} PlatformPaths */

/**
 * Situs Caddy loopback yang dituju tunnel. Kedua port sengaja di bawah 1024: kernel menolak app (tanpa
 * CAP_NET_BIND_SERVICE) yang mencoba memakainya, jadi app tidak bisa memalsukan alamat panel atau menahan Caddy.
 */
export const TUNNEL_PORT = 461;
export const TUNNEL_METRICS_PORT = 462;
export const TUNNEL_METRICS_URL = `http://127.0.0.1:${TUNNEL_METRICS_PORT}`;
export const TUNNEL_UNIT = "shiplite-tunnel.service";

const HOST_RE = /^[a-z0-9-]+\.trycloudflare\.com$/;
const POLL_MS = 2000;
/** Jawaban `/quicktunnel` hanya puluhan byte; body yang lebih panjang tidak dibaca (pembacanya jalan sebagai root). */
const MAX_BODY = 4096;

/** @typedef {{ host: string | null, ready: boolean }} TunnelStatus */

/**
 * Body sebagai teks; lebih dari MAX_BODY byte = error (sisanya tidak dibaca).
 * @param {Response} res
 */
async function limitedText(res) {
  /** @type {Uint8Array[]} */
  const chunks = [];
  let size = 0;
  for await (const chunk of res.body ?? []) {
    size += chunk.length;
    if (size > MAX_BODY) throw new Error("jawaban metrics terlalu panjang");
    chunks.push(chunk);
  }
  return Buffer.concat(chunks).toString("utf8");
}

/**
 * Status tunnel. `/quicktunnel` tetap menjawab hostname walau tunnel putus, jadi yang
 * menentukan hidup adalah `/ready`. Tidak pernah melempar.
 * @param {typeof fetch} [fetchFn]
 * @param {number} [timeoutMs] batas seluruh panggilan
 * @returns {Promise<TunnelStatus>}
 */
export async function readTunnel(fetchFn = fetch, timeoutMs = 2000) {
  try {
    /** @type {RequestInit} */
    const init = { signal: AbortSignal.timeout(timeoutMs), redirect: "error" };
    const [ready, quick] = await Promise.all([
      fetchFn(`${TUNNEL_METRICS_URL}/ready`, init),
      fetchFn(`${TUNNEL_METRICS_URL}/quicktunnel`, init),
    ]);
    await ready.body?.cancel();
    const { hostname } = /** @type {{ hostname?: unknown }} */ (JSON.parse(await limitedText(quick)));
    if (typeof hostname !== "string" || !HOST_RE.test(hostname)) return { host: null, ready: false };
    return { host: hostname, ready: ready.status === 200 };
  } catch {
    return { host: null, ready: false };
  }
}

/**
 * Tunggu sampai tunnel hidup, dicek tiap 2 detik.
 * @param {{ sys: System, fetch?: typeof fetch }} deps
 * @param {number} [limitMs]
 * @returns {Promise<string | null>} host, null = habis waktu
 */
export async function waitTunnel({ sys, fetch: fetchFn }, limitMs = 60_000) {
  for (let waited = 0; ; waited += POLL_MS) {
    const { host, ready } = await readTunnel(fetchFn);
    if (ready && host) return host;
    if (waited >= limitMs) return null;
    await sys.sleep(POLL_MS);
  }
}

/** @param {PlatformPaths} paths */
export function tunnelInstalled(paths) {
  return fs.existsSync(paths.cloudflaredBin);
}

/** @param {System} sys */
export function startTunnel(sys) {
  must(sys.run, "systemctl", ["enable", "--now", TUNNEL_UNIT]);
}

/**
 * Server tanpa unit tunnel (belum dipasang) tidak perlu dimatikan.
 * @param {PlatformPaths} paths
 * @param {System} sys
 */
export function stopTunnel(paths, sys) {
  if (!fs.existsSync(path.join(paths.systemdDir, TUNNEL_UNIT))) return;
  must(sys.run, "systemctl", ["disable", "--now", TUNNEL_UNIT]);
}
