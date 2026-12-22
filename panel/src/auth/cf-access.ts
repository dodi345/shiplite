import { createPublicKey, type JsonWebKey, type KeyObject, verify } from "node:crypto";

// Verifikasi token Cloudflare Access (header Cf-Access-Jwt-Assertion) di setiap request.
// Tanpa ini, orang yang menembak IP server langsung (melewati Cloudflare) bisa membuka panel.
// RS256, dicek: tanda tangan (kunci publik tim dari /cdn-cgi/access/certs), aud, iss, exp, nbf.

export class AccessError extends Error {}

type Jwk = JsonWebKey & { kid?: string };
export type FetchJwks = (url: string) => Promise<{ keys: Jwk[] }>;

export type AccessVerifier = (token: string | undefined) => Promise<{ email: string | null }>;

function decodePart(part: string): Record<string, unknown> {
  const value: unknown = JSON.parse(Buffer.from(part, "base64url").toString("utf8"));
  if (typeof value !== "object" || value === null) throw new AccessError("token rusak");
  return value as Record<string, unknown>;
}

export function createAccessVerifier(options: {
  teamDomain: string;
  aud: string;
  fetchJwks?: FetchJwks;
  now?: () => number;
}): AccessVerifier {
  const certsUrl = `https://${options.teamDomain}/cdn-cgi/access/certs`;
  const issuer = `https://${options.teamDomain}`;
  const fetchJwks =
    options.fetchJwks ??
    (async (url: string) => {
      const res = await fetch(url, { signal: AbortSignal.timeout(5_000) });
      if (!res.ok) throw new AccessError("kunci Cloudflare Access tidak dapat diambil");
      return (await res.json()) as { keys: Jwk[] };
    });
  const now = options.now ?? (() => Date.now());
  let keys = new Map<string, KeyObject>();
  let fetchedAt = 0;

  async function keyFor(kid: string): Promise<KeyObject> {
    const fresh = now() - fetchedAt < 60 * 60 * 1000;
    let key = fresh ? keys.get(kid) : undefined;
    // Kid tidak dikenal: ambil ulang (Cloudflare merotasi kunci), paling cepat tiap 60 detik.
    if (!key && now() - fetchedAt > 60 * 1000) {
      const jwks = await fetchJwks(certsUrl);
      keys = new Map(
        jwks.keys
          .filter((k) => typeof k.kid === "string")
          .map((k) => [k.kid as string, createPublicKey({ key: k, format: "jwk" })]),
      );
      fetchedAt = now();
      key = keys.get(kid);
    }
    if (!key) throw new AccessError("kunci token tidak dikenal");
    return key;
  }

  return async (token) => {
    if (!token) throw new AccessError("tanpa token Cloudflare Access");
    const parts = token.split(".");
    if (parts.length !== 3) throw new AccessError("token rusak");
    const [headerPart, payloadPart, signaturePart] = parts as [string, string, string];
    const header = decodePart(headerPart);
    if (header.alg !== "RS256" || typeof header.kid !== "string")
      throw new AccessError("algoritma token tidak didukung");
    const key = await keyFor(header.kid);
    const valid = verify(
      "RSA-SHA256",
      Buffer.from(`${headerPart}.${payloadPart}`),
      key,
      Buffer.from(signaturePart, "base64url"),
    );
    if (!valid) throw new AccessError("tanda tangan token salah");
    const payload = decodePart(payloadPart);
    const seconds = now() / 1000;
    const aud = Array.isArray(payload.aud) ? payload.aud : [payload.aud];
    if (!aud.includes(options.aud)) throw new AccessError("token untuk aplikasi lain");
    if (payload.iss !== issuer) throw new AccessError("penerbit token salah");
    if (typeof payload.exp !== "number" || payload.exp < seconds)
      throw new AccessError("token kedaluwarsa");
    if (typeof payload.nbf === "number" && payload.nbf > seconds + 60)
      throw new AccessError("token belum berlaku");
    return { email: typeof payload.email === "string" ? payload.email : null };
  };
}
