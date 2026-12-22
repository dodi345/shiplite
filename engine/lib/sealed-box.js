// @ts-check
// libsodium sealed box (crypto_box_seal), the form GitHub requires for secret values: an ephemeral public key, then an
// X25519 + XSalsa20-Poly1305 box with nonce BLAKE2b-24(ephemeral key || recipient key). Node has neither XSalsa20 nor
// 24-byte BLAKE2b, so both come from the libraries in engine/vendor/ (no npm; see the README there).
import { randomBytes } from "node:crypto";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);

/**
 * @typedef {object} Nacl
 * @property {(fill: (out: Uint8Array, length: number) => void) => void} setPRNG
 * @property {{ (message: Uint8Array, nonce: Uint8Array, publicKey: Uint8Array, secretKey: Uint8Array): Uint8Array, keyPair: () => { publicKey: Uint8Array, secretKey: Uint8Array } }} box
 */
/** @type {Nacl} */
const nacl = require("../vendor/tweetnacl/nacl-fast.js");
/** @type {{ blake2b: (message: Uint8Array, opts: { dkLen: number }) => Uint8Array }} */
const { blake2b } = require("../vendor/noble-hashes/blake2.js");

nacl.setPRNG((out, length) => out.set(randomBytes(length)));

const KEY_BYTES = 32;
const NONCE_BYTES = 24;

/**
 * @param {string} value
 * @param {string} publicKeyBase64 the recipient's public key
 * @returns {string} base64
 */
export function sealSecret(value, publicKeyBase64) {
  const recipient = Buffer.from(String(publicKeyBase64), "base64");
  // Compared back: Buffer.from silently drops characters that are not base64.
  if (recipient.length !== KEY_BYTES || recipient.toString("base64") !== publicKeyBase64) throw new Error("kunci publik untuk mengenkripsi secret tidak valid");
  const ephemeral = nacl.box.keyPair();
  const nonce = blake2b(Buffer.concat([ephemeral.publicKey, recipient]), { dkLen: NONCE_BYTES });
  const box = nacl.box(Buffer.from(value, "utf8"), nonce, recipient, ephemeral.secretKey);
  return Buffer.concat([ephemeral.publicKey, box]).toString("base64");
}
