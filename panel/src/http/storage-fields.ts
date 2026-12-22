// Isian penyimpanan cadangan. Aturannya cermin `storageFields` dan `parsePublic` di engine (panel tidak dapat mengimpor
// kode engine); tests/infra.test.ts membandingkan keduanya. Diperiksa di sini supaya salah isi tidak menghabiskan kode.

export type Storage = {
  endpoint: string;
  bucket: string;
  accessKeyId: string;
  secretAccessKey: string;
  region?: string;
};

function isEndpoint(input: string): boolean {
  const value = input.replace(/\/+$/, "");
  if (/^[0-9a-f]{32}$/i.test(value)) return true; // account ID Cloudflare R2
  const url = URL.parse(value);
  return url !== null && url.protocol === "https:" && url.pathname === "/" && url.search === "";
}

const REQUIRED: [keyof Storage, (value: string) => boolean, string][] = [
  [
    "endpoint",
    isEndpoint,
    "Endpoint harus berupa alamat https tanpa nama bucket, atau account ID Cloudflare R2.",
  ],
  [
    "bucket",
    (value) => /^[a-z0-9][a-z0-9-]{1,61}[a-z0-9]$/.test(value),
    "Nama bucket harus terdiri dari 3–63 huruf kecil, angka, atau tanda hubung.",
  ],
  [
    "accessKeyId",
    (value) => /^[A-Za-z0-9]{16,128}$/.test(value),
    "Access Key ID harus terdiri dari 16–128 huruf atau angka.",
  ],
  [
    "secretAccessKey",
    (value) => /^[A-Za-z0-9/+=]{16,128}$/.test(value),
    "Secret Access Key harus terdiri dari 16–128 huruf, angka, atau tanda / + =.",
  ],
];

type Parsed = { storage: Storage; publicKey: string | null } | { problem: string };

/** `region` boleh tidak ada; `publicKey` null = pakai kunci yang lama. Pesan tidak pernah memuat isiannya. */
export function parseStorage(body: unknown): Parsed {
  const input = (body ?? {}) as { storage?: Record<string, unknown> | null; publicKey?: unknown };
  const fields: Record<string, string> = {};
  for (const [field, valid, problem] of REQUIRED) {
    const value = input.storage?.[field];
    if (typeof value !== "string" || !valid(value.trim())) return { problem };
    fields[field] = value.trim();
  }
  const region = input.storage?.region;
  if (region !== undefined) {
    if (typeof region !== "string" || !/^[a-z0-9-]{0,40}$/.test(region.trim()))
      return {
        problem: "Region harus terdiri dari huruf kecil, angka, atau tanda hubung (maksimal 40).",
      };
    fields.region = region.trim();
  }
  const { publicKey } = input;
  if (publicKey !== null) {
    if (typeof publicKey !== "string" || !/^spb-pub-[A-Za-z0-9_-]{43}$/.test(publicKey.trim()))
      return { problem: "Kunci publik cadangan tidak valid." };
  }
  return { storage: fields as Storage, publicKey: publicKey === null ? null : publicKey.trim() };
}
