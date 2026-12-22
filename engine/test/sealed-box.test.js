// @ts-check
import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";
import { sealSecret } from "../lib/sealed-box.js";
import { openSealed } from "./fixtures/github.js";

/**
 * Sealed boxes made by libsodium-wrappers 0.9.0 (crypto_box_seal), with throwaway keys: recipient = public key,
 * openingKey = its private key.
 * @type {{ name: string, message: string, recipient: string, openingKey: string, box: string }[]}
 */
const VECTORS = JSON.parse(fs.readFileSync(path.join(import.meta.dirname, "fixtures", "sealed-box.json"), "utf8"));
const VENDOR = path.resolve(import.meta.dirname, "..", "vendor");

describe("sealSecret", () => {
  it("matches vectors made by libsodium-wrappers, including empty, multi-line and UTF-8 text", () => {
    assert.equal(VECTORS.length, 5);
    for (const { name, message, recipient, openingKey, box } of VECTORS) {
      // This test's opener reads a box made by libsodium, then one made by sealSecret: the format is the same.
      assert.equal(openSealed(box, recipient, openingKey), message, name);
      const sealed = sealSecret(message, recipient);
      assert.equal(sealed.length, box.length, name);
      assert.equal(openSealed(sealed, recipient, openingKey), message, name);
      assert.notEqual(sealSecret(message, recipient), sealed, `${name}: kunci sementaranya harus selalu baru`);
    }
  });

  it("a public key that is not 32 bytes of base64 is refused, without quoting the value", () => {
    for (const key of ["", "abc", Buffer.alloc(31).toString("base64"), Buffer.alloc(33).toString("base64"), `${Buffer.alloc(32).toString("base64")}!`, /** @type {any} */ (null)]) {
      assert.throws(() => sealSecret("nilai-rahasia", key), (/** @type {Error} */ error) => /kunci publik/.test(error.message) && !error.message.includes("nilai-rahasia"));
    }
  });
});

describe("engine/vendor", () => {
  it("files match the recorded sha256, and there are no other files", () => {
    const listed = [...fs.readFileSync(path.join(VENDOR, "README.md"), "utf8").matchAll(/^([0-9a-f]{64}) {2}(\S+)$/gm)].map(([, sum, file]) => `${file} ${sum}`);
    const present = fs
      .readdirSync(VENDOR, { recursive: true, withFileTypes: true })
      .filter((entry) => !entry.isDirectory())
      .map((entry) => path.join(entry.parentPath, entry.name))
      .filter((file) => file !== path.join(VENDOR, "README.md"))
      .map((file) => `${path.relative(VENDOR, file)} ${crypto.createHash("sha256").update(fs.readFileSync(file)).digest("hex")}`);
    assert.ok(present.length > 0);
    assert.deepEqual(present.sort(), listed.sort());
  });
});
