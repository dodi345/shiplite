import { generateKeyPairSync, sign } from "node:crypto";
import { describe, expect, it } from "vitest";
import { AccessError, createAccessVerifier } from "../src/auth/cf-access.js";
import { hashPassword, verifyPassword } from "../src/auth/password.js";
import { base32Decode, base32Encode, codeAt, otpauthUri, verifyTotp } from "../src/auth/totp.js";
import { ConfigError, parseConfig } from "../src/config.js";

describe("TOTP (RFC 6238)", () => {
  // Vektor uji RFC 6238 (SHA1, secret "12345678901234567890"): T=59 → 94287082 (8 digit) → 6 digit "287082".
  const secret = base32Encode(Buffer.from("12345678901234567890"));

  it("base32 bolak-balik dan vektor uji RFC", () => {
    expect(base32Decode(secret).toString()).toBe("12345678901234567890");
    expect(codeAt(secret, Math.floor(59 / 30))).toBe("287082");
    expect(codeAt(secret, Math.floor(1111111109 / 30))).toBe("081804");
  });

  it("jendela ±1 langkah; kode yang sudah dipakai ditolak; format salah ditolak", () => {
    const now = 1_795_600_000_000;
    const step = Math.floor(now / 30_000);
    expect(verifyTotp(secret, codeAt(secret, step), now, null)).toBe(step);
    expect(verifyTotp(secret, codeAt(secret, step - 1), now, null)).toBe(step - 1);
    expect(verifyTotp(secret, codeAt(secret, step - 2), now, null)).toBeNull();
    expect(verifyTotp(secret, codeAt(secret, step), now, step)).toBeNull();
    expect(verifyTotp(secret, "12345", now, null)).toBeNull();
    expect(otpauthUri(secret, "admin")).toContain(`secret=${secret}`);
    expect(otpauthUri(secret, "admin")).toContain("issuer=Shiplite");
  });
});

describe("password (scrypt)", () => {
  it("cocok hanya dengan password yang sama; format rusak = false", async () => {
    const hash = await hashPassword("kata-sandi-panjang-123");
    expect(hash.startsWith("scrypt$32768$8$1$")).toBe(true);
    expect(await verifyPassword("kata-sandi-panjang-123", hash)).toBe(true);
    expect(await verifyPassword("salah", hash)).toBe(false);
    expect(await verifyPassword("x", "bukan-hash")).toBe(false);
  });
});

describe("Cloudflare Access JWT", () => {
  const { privateKey, publicKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
  const jwk = { ...publicKey.export({ format: "jwk" }), kid: "kunci-1", alg: "RS256" };
  const team = "admin.cloudflareaccess.com";
  const now = 1_795_600_000_000;

  function token(payload: Record<string, unknown>, kid = "kunci-1", key = privateKey) {
    const header = Buffer.from(JSON.stringify({ alg: "RS256", kid, typ: "JWT" })).toString(
      "base64url",
    );
    const body = Buffer.from(
      JSON.stringify({
        aud: ["aud-panel"],
        iss: `https://${team}`,
        exp: now / 1000 + 60,
        email: "admin@example.test",
        ...payload,
      }),
    ).toString("base64url");
    const signature = sign("RSA-SHA256", Buffer.from(`${header}.${body}`), key).toString(
      "base64url",
    );
    return `${header}.${body}.${signature}`;
  }

  function verifier() {
    let fetches = 0;
    const verify = createAccessVerifier({
      teamDomain: team,
      aud: "aud-panel",
      now: () => now,
      fetchJwks: async (url) => {
        fetches += 1;
        expect(url).toBe(`https://${team}/cdn-cgi/access/certs`);
        return { keys: [jwk] };
      },
    });
    return { verify, fetches: () => fetches };
  }

  it("token sah → email; kunci disimpan (tidak diambil ulang tiap request)", async () => {
    const { verify, fetches } = verifier();
    await expect(verify(token({}))).resolves.toEqual({ email: "admin@example.test" });
    await verify(token({}));
    expect(fetches()).toBe(1);
  });

  it("ditolak: tanpa token, aud lain, penerbit lain, kedaluwarsa, tanda tangan salah, kid asing", async () => {
    const { verify } = verifier();
    const other = generateKeyPairSync("rsa", { modulusLength: 2048 }).privateKey;
    for (const bad of [
      undefined,
      "bukan.token",
      token({ aud: ["aplikasi-lain"] }),
      token({ iss: "https://lain.cloudflareaccess.com" }),
      token({ exp: now / 1000 - 1 }),
      token({}, "kunci-1", other),
      token({}, "kunci-asing"),
    ]) {
      await expect(verify(bad)).rejects.toBeInstanceOf(AccessError);
    }
  });
});

describe("config", () => {
  it("config tanpa CF_ACCESS_* dan tanpa PANEL_ORIGIN diterima", () => {
    const config = parseConfig({});
    expect(config.port).toBe(4600);
    expect(config.doorsFile).toBe("data/doors.json");
    expect(config.devOrigin).toBeNull();
    expect(parseConfig({ PANEL_DOORS_FILE: "/x/doors.json" }).doorsFile).toBe("/x/doors.json");
  });

  it("PANEL_ORIGIN, CF_ACCESS_*, dan PANEL_INSECURE_DEV lama diabaikan tanpa error", () => {
    expect(() =>
      parseConfig({
        PANEL_ORIGIN: "https://panel.example.com",
        CF_ACCESS_TEAM_DOMAIN: "evil.com",
        CF_ACCESS_AUD: "aud",
        PANEL_INSECURE_DEV: "true",
      }),
    ).not.toThrow();
  });

  it("PANEL_DEV_ORIGIN selain http://localhost:<port> atau http://127.0.0.1:<port> ditolak", () => {
    expect(parseConfig({ PANEL_DEV_ORIGIN: "http://localhost:5174" }).devOrigin).toBe(
      "http://localhost:5174",
    );
    expect(parseConfig({ PANEL_DEV_ORIGIN: "http://127.0.0.1:5174" }).devOrigin).toBe(
      "http://127.0.0.1:5174",
    );
    for (const bad of [
      "https://localhost:5174",
      "http://localhost",
      "http://example.com:5174",
      "http://localhost:5174/x",
    ])
      expect(() => parseConfig({ PANEL_DEV_ORIGIN: bad })).toThrow(ConfigError);
  });
});
