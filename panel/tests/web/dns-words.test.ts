import { describe, expect, it } from "vitest";
import type { DnsStatus, DomainCheck } from "../../web/src/api";
import {
  autoOption,
  certificateWords,
  checkSettled,
  checkWords,
  type DomainMode,
  manualDomains,
  oncePerDomain,
  outsideText,
  proposeMode,
  recordName,
  zoneOf,
} from "../../web/src/lib/dns-words";

const SERVER = "192.0.2.10";
const OTHER = "198.51.100.7";
const answer = (extra: Partial<DomainCheck>): DomainCheck => ({
  state: "ok",
  a: [SERVER],
  aaaa: [],
  expected: SERVER,
  certificate: "waiting",
  ...extra,
});
const connected = (
  used: string[],
  zoneNames?: string[] | null,
): Extract<DnsStatus, { configured: true }> => ({
  configured: true,
  originIp: SERVER,
  zones: used.map((name) => ({
    name,
    status: "active",
    ssl: "strict",
    origin: { kind: "here", ip: SERVER },
    domains: [],
  })),
  outside: [],
  manual: [],
  ...(zoneNames === undefined ? {} : { zoneNames }),
});

describe("result of a manual domain check", () => {
  it("correct record", () => {
    const words = checkWords(answer({}));
    expect(words).toMatchObject({ status: "ok", label: "Sudah benar" });
  });

  it("no record yet: create it", () => {
    const words = checkWords(answer({ state: "missing", a: [] }));
    expect(words).toMatchObject({ status: "warn", label: "Belum dibuat" });
    expect(words.text).toContain("Buat catatan A di atas");
  });

  it("another address: names it, and allows for a CDN or proxy", () => {
    const words = checkWords(answer({ state: "elsewhere", a: [OTHER] }));
    expect(words).toMatchObject({ status: "warn", label: "Mengarah ke alamat lain" });
    expect(words.text).toContain(OTHER);
    expect(words.text).toMatch(/CDN atau proxy/);
  });

  it("this server and another address: wait if just replaced, delete only if it is still there", () => {
    const words = checkWords(answer({ state: "elsewhere", a: [SERVER, OTHER] }));
    expect(words).toMatchObject({ status: "warn", label: "Alamat lain masih terbaca" });
    expect(words.text).toContain("Jika catatan A-nya baru saja Anda ganti, tunggu");
    expect(words.text).toContain(`Jika catatan dengan nilai ${OTHER} masih ada`);
    expect(words.text).not.toContain(SERVER);
    expect(words.text).not.toContain("CDN");
  });

  it("only old answers after a change: waiting is mentioned, not only another change", () => {
    const old = answer({ state: "elsewhere", a: [OTHER] });
    expect(checkWords(old).text).toContain("baru saja Anda ganti, tunggu");
    const v6 = answer({ state: "ipv6", aaaa: ["2001:db8::7"] });
    expect(checkWords(v6).text).toContain("baru saja Anda hapus, tunggu");
  });

  it("AAAA record of another server: remove it, and create the A record if that is missing", () => {
    const wrong = answer({ state: "ipv6", aaaa: ["2001:db8::7"] });
    expect(checkWords(wrong)).toMatchObject({ status: "warn", label: "Alamat IPv6 berbeda" });
    expect(checkWords(wrong).text).toContain("2001:db8::7");
    expect(checkWords(wrong).text).not.toContain("buat catatan A");
    expect(checkWords({ ...wrong, a: [] }).text).toContain("buat catatan A");
  });

  it("lookup failed: not called wrong", () => {
    const words = checkWords(answer({ state: "unknown", a: [] }));
    expect(words).toMatchObject({ status: "off", label: "Belum dapat dipastikan" });
    expect(words.text).toContain("Periksa lagi");
  });

  const RESULTS: [string, Partial<DomainCheck>][] = [
    ["ok", { state: "ok" }],
    ["missing", { state: "missing", a: [] }],
    ["elsewhere", { state: "elsewhere", a: [OTHER] }],
    ["elsewhere, mixed", { state: "elsewhere", a: [SERVER, OTHER] }],
    ["ipv6", { state: "ipv6", aaaa: ["2001:db8::7"] }],
    ["unknown", { state: "unknown", a: [] }],
  ];

  it.each(RESULTS)("certificate valid on this server, record %s", (name, extra) => {
    const words = certificateWords(answer({ ...extra, certificate: "ok" }), true);
    expect(words).toEqual(
      name === "ok"
        ? { status: "ok", label: "Siap", text: "Domain ini dapat dibuka melalui HTTPS." }
        : {
            status: "ok",
            label: "Terpasang",
            text: "Sertifikat domain ini sudah terpasang di server ini.",
          },
    );
  });

  it.each(RESULTS)("certificate waiting, record %s", (name, extra) => {
    const words = certificateWords(answer(extra), true);
    expect(words).toMatchObject({ status: "off", label: "Menunggu" });
    const expected: Record<string, string> = {
      ok: "beberapa menit",
      elsewhere: "Jika domain memakai CDN atau proxy",
      "elsewhere, mixed": "Selama alamat lain masih terbaca",
    };
    expect(words.text).toContain(expected[name] ?? "setelah catatan DNS benar");
    // Beside "this is normal behind a CDN" it must not say that the record is wrong.
    if (name.startsWith("elsewhere")) expect(words.text).not.toContain("setelah catatan DNS benar");
    expect(certificateWords(answer(extra), false).text).toContain("deployment pertama");
  });

  it("before the first deployment the domain is never said to open", () => {
    expect(certificateWords(answer({ certificate: "ok" }), false).label).toBe("Terpasang");
  });

  it("automatic checks stop once nothing is left to wait for", () => {
    expect(checkSettled(answer({ certificate: "ok" }), true)).toBe(true);
    // Behind a CDN the address stays different; the certificate shows that it works.
    const cdn = answer({ state: "elsewhere", a: [OTHER], certificate: "ok" });
    expect(checkSettled(cdn, true)).toBe(true);
    // This server and another address: an old answer or a record that is still there.
    const mixed = answer({ state: "elsewhere", a: [SERVER, OTHER], certificate: "ok" });
    expect(checkSettled(mixed, true)).toBe(false);
    expect(checkSettled(mixed, false)).toBe(false);
    expect(checkSettled(answer({}), true)).toBe(false);
    expect(checkSettled(answer({ state: "missing", certificate: "ok" }), true)).toBe(false);
    // Before the first deployment there is no certificate to wait for.
    expect(checkSettled(answer({}), false)).toBe(true);
  });
});

describe("proposed mode", () => {
  const proposal = (domain: string, dns: DnsStatus | null): [DomainMode, string] => {
    const option = autoOption(domain, dns);
    return [proposeMode(option), option.state];
  };

  it("without Cloudflare: manual, automatic not offered", () => {
    expect(proposal("toko.example.com", { configured: false })).toEqual(["manual", "off"]);
    expect(autoOption("toko.example.com", { configured: false }).text).toContain("Cloudflare");
  });

  it("zone in the account: automatic, also if no app uses that zone yet", () => {
    expect(proposal("toko.example.com", connected([], ["example.com"]))).toEqual(["auto", "ok"]);
    expect(proposal("example.com", connected(["example.com"]))).toEqual(["auto", "ok"]);
  });

  it("zone not in the account: manual, automatic not offered", () => {
    const dns = connected(["example.com"], ["example.com"]);
    expect(proposal("toko.example.net", dns)).toEqual(["manual", "off"]);
    expect(proposal("notexample.com", dns)).toEqual(["manual", "off"]);
    expect(proposal("toko.example.com", connected([], []))).toEqual(["manual", "off"]);
  });

  it("zone list unknown: manual, but automatic can be chosen and nothing is claimed", () => {
    for (const dns of [connected(["example.com"]), connected(["example.com"], null)]) {
      expect(proposal("toko.example.net", dns)).toEqual(["manual", "unsure"]);
      expect(autoOption("toko.example.net", dns).text).toContain("hanya jika");
    }
  });

  it("Cloudflare state unreadable: manual", () => {
    expect(proposal("toko.example.com", null)).toEqual(["manual", "off"]);
  });
});

it("record name as domain providers ask for it", () => {
  expect(zoneOf("a.b.example.com", ["example.com", "b.example.com"])).toBe("b.example.com");
  expect(zoneOf("notexample.com", ["example.com"])).toBeNull();
  expect(recordName("example.com", "example.com")).toBe("@");
  expect(recordName("api.toko.example.com", "example.com")).toBe("api.toko");
  expect(recordName("toko.example.com", null)).toBe("toko.example.com");
  // A registered domain under a two-part ending is not a subdomain.
  expect(zoneOf("example.co.id", ["example.co.id"])).toBe("example.co.id");
  expect(recordName("example.co.id", "example.co.id")).toBe("@");
  expect(recordName("toko.example.co.id", "example.co.id")).toBe("toko");
  expect(recordName("example.co.id", null)).toBe("example.co.id");
});

it("manual domains: from the engine, or every app domain without Cloudflare", () => {
  const apps = [
    { name: "toko", domains: ["toko.example.com", "example.com"] },
    { name: "baru", domains: [] },
    // The address of the panel belongs to Pengaturan.
    { name: "panel", domains: ["panel.example.com"] },
  ];
  expect(manualDomains({ configured: false }, apps)).toEqual([
    { domain: "toko.example.com", app: "toko" },
    { domain: "example.com", app: "toko" },
  ]);
  const manual = [{ domain: "blog.example.net", app: "blog" }];
  expect(manualDomains({ ...connected([]), manual }, apps)).toEqual(manual);
  // An older engine does not send the list.
  expect(manualDomains({ ...connected([]), manual: undefined }, apps)).toEqual([]);
});

it("a domain that several apps share is listed once, with all of them", () => {
  const rows = [
    { domain: "toko.example.com", app: "toko-web", state: "ok" },
    { domain: "blog.example.com", app: "blog", state: "fix" },
    { domain: "toko.example.com", app: "toko-api", state: "ok" },
  ];
  expect(oncePerDomain(rows)).toEqual([
    { domain: "toko.example.com", app: "toko-web", apps: ["toko-web", "toko-api"], state: "ok" },
    { domain: "blog.example.com", app: "blog", apps: ["blog"], state: "fix" },
  ]);
  expect(oncePerDomain([])).toEqual([]);
});

it("a domain that will be refused mentions manual mode as a way out", () => {
  expect(outsideText({ zones: [{}], outside: [] })).toContain("ke mode manual");
});
