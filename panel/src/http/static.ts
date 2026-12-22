import { existsSync } from "node:fs";
import { readFile, stat } from "node:fs/promises";
import { extname, resolve, sep } from "node:path";
import type { Context } from "hono";

const TYPES: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".ico": "image/x-icon",
  ".json": "application/json",
  ".woff2": "font/woff2",
};

export function webRootIfBuilt(path: string): string | null {
  return existsSync(resolve(path, "index.html")) ? path : null;
}

/** File dari dist/web; path lain → index.html (route SPA). Aset ber-hash di-cache lama. */
export async function serveStatic(c: Context, root: string): Promise<Response> {
  const base = resolve(root);
  const requested = resolve(base, `.${decodeURIComponent(c.req.path)}`);
  let file = requested.startsWith(base + sep) ? requested : resolve(base, "index.html");
  const info = await stat(file).catch(() => null);
  if (!info?.isFile()) file = resolve(base, "index.html");
  const body = await readFile(file);
  const type = TYPES[extname(file)] ?? "application/octet-stream";
  // Huruf tidak ber-hash, tetapi hampir tidak pernah berubah; tanpa cache teks berkedip setiap halaman dimuat.
  const cache = file.includes(`${sep}assets${sep}`)
    ? "public, max-age=31536000, immutable"
    : extname(file) === ".woff2"
      ? "public, max-age=2592000"
      : "no-cache";
  return c.body(body, 200, {
    "Content-Type": type,
    "Cache-Control": cache,
  });
}
