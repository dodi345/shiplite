import { spaceOption } from "./commands";

// Kunci cadangan di peramban (WebCrypto). Kunci privat pemilik hanya dipakai di sini: yang dikirim ke server adalah
// kunci untuk satu berkas. Hitungannya sama dengan engine/lib/backup-crypto.js (X25519 + HKDF-SHA256) dan formatnya
// beku; tests/web/backup-key.test.ts mencocokkan keduanya. Pesan kesalahan tidak pernah memuat isi kunci.

type Bytes = Uint8Array<ArrayBuffer>;

const PUBLIC_PREFIX = "spb-pub-";
const PRIVATE_PREFIX = "spb-priv-";
/** 32 byte dalam base64url tanpa "=". */
const KEY_TEXT = "[A-Za-z0-9_-]{43}";
const PUBLIC_KEY = new RegExp(`^${PUBLIC_PREFIX}${KEY_TEXT}$`);
const PRIVATE_KEY = new RegExp(`^${PRIVATE_PREFIX}${KEY_TEXT}$`);
const PRIVATE_KEYS_INSIDE = new RegExp(`(?<![\\w-])${PRIVATE_PREFIX}${KEY_TEXT}(?![\\w-])`, "g");

/** Kepala berkas: "SPB1" (4) + kunci publik sementara (32) + nonce (12). */
const MAGIC = "SPB1";
const HEADER_LENGTH = 48;
const INFO = "server-platform backup v1";

/** Awalan DER PKCS#8 untuk kunci privat X25519, diikuti 32 byte kunci. */
const PKCS8_PREFIX = [
  0x30, 0x2e, 0x02, 0x01, 0x00, 0x30, 0x05, 0x06, 0x03, 0x2b, 0x65, 0x6e, 0x04, 0x22, 0x04, 0x20,
];
/** Titik dasar X25519: hasil kali kunci privat dengannya adalah kunci publiknya. */
const BASE_POINT = Uint8Array.from({ length: 32 }, (_, index) => (index === 0 ? 9 : 0));

const X25519 = "X25519";

function fromBase64(text: string): Bytes {
  const binary = atob(text.replaceAll("-", "+").replaceAll("_", "/"));
  return Uint8Array.from(binary, (char) => char.charCodeAt(0));
}
const toBase64url = (bytes: Bytes) =>
  btoa(String.fromCharCode(...bytes))
    .replaceAll("+", "-")
    .replaceAll("/", "_")
    .replaceAll("=", "");

/** Peramban lama, atau halaman tanpa HTTPS, tidak dapat menghitung kunci ini. */
export async function supportsX25519(): Promise<boolean> {
  try {
    await crypto.subtle.generateKey(X25519, false, ["deriveBits"]);
    return true;
  } catch {
    return false;
  }
}

/** Pasangan kunci baru dalam bentuk teks yang dapat disalin, sama dengan generateBackupKeys di engine. */
export async function generateKeys(): Promise<{ publicKey: string; privateKey: string }> {
  const pair = (await crypto.subtle.generateKey(X25519, true, ["deriveBits"])) as CryptoKeyPair;
  const { x, d } = await crypto.subtle.exportKey("jwk", pair.privateKey);
  return { publicKey: `${PUBLIC_PREFIX}${x}`, privateKey: `${PRIVATE_PREFIX}${d}` };
}

/** Semua kunci privat di dalam isi berkas atau catatan, masing-masing sekali. */
export const findPrivateKeys = (text: string): string[] => [
  ...new Set(text.match(PRIVATE_KEYS_INSIDE) ?? []),
];

const publicBytes = (publicKey: string) =>
  toBase64url(fromBase64(publicKey.trim().slice(PUBLIC_PREFIX.length)));

/**
 * Kunci publik yang sama? Dibandingkan sebagai byte: karakter terakhir teks base64url memuat bit sisa yang tidak
 * berarti, jadi dua teks yang berbeda dapat berupa kunci yang sama.
 */
export const sameKey = (a: string | null, b: string | null): boolean =>
  a !== null && b !== null && publicBytes(a) === publicBytes(b);

async function sharedBits(privateKey: CryptoKey, publicBytes: Bytes): Promise<Bytes> {
  const publicKey = await crypto.subtle.importKey("raw", publicBytes, X25519, true, []);
  return new Uint8Array(
    await crypto.subtle.deriveBits({ name: X25519, public: publicKey }, privateKey, 256),
  );
}

/** Kunci privat yang siap dipakai (tidak dapat dibaca lagi) dan 32 byte kunci publiknya. */
async function openPrivateKey(text: string) {
  const encoded = Uint8Array.of(...PKCS8_PREFIX, ...fromBase64(text.slice(PRIVATE_PREFIX.length)));
  const key = await crypto.subtle.importKey("pkcs8", encoded, X25519, false, ["deriveBits"]);
  encoded.fill(0);
  return { key, own: await sharedBits(key, BASE_POINT) };
}

/** Kunci yang sah, tetapi bukan pasangan kunci publik yang sedang dipakai server. */
export class KeyMismatchError extends Error {}

async function openMatching(privateKey: string, publicKey: string) {
  const text = privateKey.trim();
  if (text === "") throw new Error("Masukkan kunci privat cadangan.");
  if (!PRIVATE_KEY.test(text))
    throw new Error("Kunci privat harus diawali spb-priv- dan disalin utuh (52 karakter).");
  const opened = await openPrivateKey(text);
  if (toBase64url(opened.own) !== publicBytes(publicKey))
    throw new KeyMismatchError(
      "Kunci privat tidak cocok dengan kunci yang sedang dipakai server ini. Kemungkinan kuncinya pernah diganti, atau kunci ini milik server lain.",
    );
  return opened;
}

/** Melempar jika teksnya bukan kunci privat, atau bukan pasangan `publicKey` (KeyMismatchError). */
export async function checkPrivateKey(privateKey: string, publicKey: string): Promise<void> {
  await openMatching(privateKey, publicKey);
}

export const isPublicKey = (text: string): boolean => PUBLIC_KEY.test(text);

/** Dari beberapa kunci privat, yang cocok dengan kunci yang sedang dipakai server. */
export async function matchingKey(privateKeys: string[], publicKey: string): Promise<string> {
  for (const privateKey of privateKeys) {
    try {
      await openMatching(privateKey, publicKey);
      return privateKey;
    } catch (error) {
      if (!(error instanceof KeyMismatchError)) throw error;
    }
  }
  throw new KeyMismatchError(
    `Tidak satu pun dari ${privateKeys.length} kunci privat di dalam berkas cocok dengan kunci yang sedang dipakai server ini.`,
  );
}

/**
 * Kunci publik dari kunci yang sudah dimiliki pengguna: spb-priv-… (dihitung di sini) atau spb-pub-….
 * `proven`: pengguna terbukti memegang kunci privatnya.
 */
export async function readBackupKey(
  input: string,
): Promise<{ publicKey: string; proven: boolean }> {
  const text = input.trim();
  if (text === "") throw new Error("Masukkan kunci cadangan yang sudah Anda miliki.");
  if (PUBLIC_KEY.test(text)) return { publicKey: text, proven: false };
  if (!PRIVATE_KEY.test(text))
    throw new Error("Kunci harus diawali spb-priv- atau spb-pub-, dan disalin utuh.");
  try {
    const { own } = await openPrivateKey(text);
    return { publicKey: `${PUBLIC_PREFIX}${toBase64url(own)}`, proven: true };
  } catch {
    throw new Error(
      "Peramban ini belum dapat mengolah kunci privat. Perbarui peramban Anda, atau masukkan kunci publiknya (spb-pub-…).",
    );
  }
}

/**
 * Kunci untuk satu berkas cadangan (base64url, 32 byte), dihitung dari kepala berkas itu.
 * @throws Error dengan pesan yang siap ditampilkan
 */
export async function fileKeyFor(
  privateKey: string,
  publicKey: string,
  headerBase64: string,
): Promise<string> {
  const { key, own } = await openMatching(privateKey, publicKey);
  try {
    const header = fromBase64(headerBase64);
    const magic = String.fromCharCode(...header.slice(0, MAGIC.length));
    if (header.length !== HEADER_LENGTH || magic !== MAGIC)
      throw new Error("bukan kepala berkas cadangan");
    const ephemeral = header.slice(4, 36);
    // Kunci sementara yang tidak sah (hasilnya nol) ditolak deriveBits.
    const shared = await sharedBits(key, ephemeral);
    const material = await crypto.subtle.importKey("raw", shared, "HKDF", false, ["deriveBits"]);
    const derived = await crypto.subtle.deriveBits(
      {
        name: "HKDF",
        hash: "SHA-256",
        salt: Uint8Array.of(...ephemeral, ...own),
        info: new TextEncoder().encode(INFO),
      },
      material,
      256,
    );
    return toBase64url(new Uint8Array(derived));
  } catch {
    throw new Error("Berkas cadangan ini rusak atau bukan buatan Shiplite. Pilih cadangan lain.");
  }
}

/** Part of the public key in the name of the file, so that it can be told from other keys. */
const NAME_PART = 12;

/**
 * Name of the file with the private key. `space` = name of the space on a shared server, where one person can hold the
 * keys of several spaces; null = the server has one space.
 */
export function keyFileName(publicKey: string, date: string, space: string | null): string {
  const start = publicKey.slice(PUBLIC_PREFIX.length, PUBLIC_PREFIX.length + NAME_PART);
  const owner = (space ?? "").toLowerCase().replace(/[^a-z0-9]+/g, "-");
  const parts = ["kunci-privat-cadangan", owner.replace(/^-|-$/g, ""), start, date];
  return `${parts.filter(Boolean).join("-")}.txt`;
}

/** How the storage of a space is set up without a browser; null = this user cannot, because it takes the terminal. */
export const setupCommand = (role: "manager" | "member", space: string): string | null =>
  role === "manager" ? `sudo shiplite backup-setup${spaceOption(space)}` : null;
