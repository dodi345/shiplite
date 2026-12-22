import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Hono } from "hono";
import { afterAll, beforeAll, expect, it } from "vitest";
import { serveStatic } from "../../src/http/static";

let root = "";
const app = new Hono().get("*", (c) => serveStatic(c, root));
const cache = async (path: string) => (await app.request(path)).headers.get("cache-control");

beforeAll(async () => {
  root = await mkdtemp(join(tmpdir(), "panel-static-"));
  await mkdir(join(root, "assets"));
  for (const file of ["index.html", "theme.js", "geist.woff2", "assets/a.js"])
    await writeFile(join(root, file), "x");
});
afterAll(() => rm(root, { recursive: true, force: true }));

it("huruf disimpan peramban 30 hari; halaman dan theme.js selalu yang terbaru", async () => {
  expect(await cache("/geist.woff2")).toBe("public, max-age=2592000");
  expect(await cache("/assets/a.js")).toBe("public, max-age=31536000, immutable");
  expect(await cache("/theme.js")).toBe("no-cache");
  expect(await cache("/apps/toko")).toBe("no-cache");
});
