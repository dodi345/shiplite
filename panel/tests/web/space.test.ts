import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { MemoryRouter, Route, Routes } from "react-router";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  type AppInfo,
  getApp,
  getUsage,
  onSpaceLost,
  requestSpace,
  type Session,
  setDomainModes,
} from "../../web/src/api";
import { keepLast } from "../../web/src/lib/keep-last";
import {
  followApp,
  menuFor,
  ownLoss,
  placeAfterSwitch,
  spaceLeft,
  spaceMemory,
  spaceToOpen,
} from "../../web/src/lib/space";
import { cpuShare, quotaWords, restartEffect } from "../../web/src/lib/usage";
import { OverviewProvider } from "../../web/src/overview";
import { appStatus, isRunning } from "../../web/src/pages/app/status";
import { ActiveSpacePages, MenuPages, SpacePages } from "../../web/src/pages/guards";
import { SessionProvider } from "../../web/src/session";
import { Shell, splitMenu } from "../../web/src/ui/shell";

// Reads the theme from the browser.
vi.mock("../../web/src/ui/theme", () => ({ ThemeButton: () => null }));

const MAIN = { id: "main", name: "Utama", frozen: false };
const TOKO = { id: "s3f9k2", name: "Toko Budi", frozen: false };
const BLOG = { id: "s7a1bc", name: "Blog Siti", frozen: false };
const session = (extra: Partial<Session> = {}): Session => ({
  username: "budi",
  cfEmail: null,
  entry: "domain",
  role: "manager",
  spaces: [MAIN],
  shared: false,
  doorWarning: null,
  notice: null,
  ...extra,
});
const labels = (of: Session, group: string) =>
  menuFor(of)
    .filter((item) => item.group === group)
    .map(({ label }) => label);

describe("menuFor", () => {
  it("one space looks like 0.5, with Database", () => {
    expect(menuFor(session()).map(({ to, label }) => [to, label])).toEqual([
      ["/", "Aplikasi"],
      ["/domains", "Domain"],
      ["/databases", "Database"],
      ["/backups", "Cadangan"],
      ["/activity", "Aktivitas"],
      ["/server", "Kondisi server"],
      ["/runtimes", "Runtime"],
      ["/connections", "Sambungan"],
      ["/settings", "Pengaturan"],
      ["/guide", "Panduan"],
    ]);
    expect(labels(session(), "main")).toEqual([
      "Aplikasi",
      "Domain",
      "Database",
      "Cadangan",
      "Aktivitas",
    ]);
    expect(JSON.stringify(menuFor(session()))).not.toMatch(/ruang/i);
  });

  it("a member has no Server group", () => {
    const member = session({ role: "member", spaces: [TOKO], shared: true });
    expect(labels(member, "server")).toEqual([]);
    expect(labels(member, "main")).toEqual([
      "Aplikasi",
      "Domain",
      "Database",
      "Cadangan",
      "Aktivitas",
      "Sambungan",
      "Pemakaian",
    ]);
    expect(labels(member, "own")).toEqual(["Akun", "Panduan"]);
  });

  it("a manager of a shared server also has Ruang", () => {
    const manager = session({ shared: true });
    expect(labels(manager, "server")).toEqual([
      "Ruang",
      "Kondisi server",
      "Runtime",
      "Pengaturan",
      "Panduan",
    ]);
    expect(labels(manager, "main")).toContain("Pemakaian");
  });

  it("the bar of a phone keeps Aktivitas, which shows the alerts; Database is on the Lainnya page", () => {
    const { bar, more } = splitMenu(menuFor(session()));
    expect(bar.map(({ label }) => label)).toEqual(["Aplikasi", "Domain", "Cadangan", "Aktivitas"]);
    expect(more[0]?.label).toBe("Database");
  });

  it("an account without a space gets no pages of a space", () => {
    expect(labels(session({ role: "member", spaces: [], shared: true }), "main")).toEqual([]);
    expect(labels(session({ spaces: [], shared: true }), "server")).toContain("Ruang");
  });
});

describe("what is kept from one space or user to the next", () => {
  it("an answer is only given back to the same key, and not for long", () => {
    let now = 0;
    const last = keepLast<string>(1000, () => now);
    last.put("budi/toko/101", "usulan toko");
    expect(last.get("budi/toko/101")).toBe("usulan toko");
    expect(last.get("budi/blog/101")).toBeNull();
    expect(last.get("siti/toko/101")).toBeNull();
    now = 1000;
    expect(last.get("budi/toko/101")).toBeNull();
    last.put("budi/toko/101", "baru");
    last.clear();
    expect(last.get("budi/toko/101")).toBeNull();
  });

  it("names the active space that this user has lost", () => {
    const before = session({ shared: true, spaces: [MAIN, TOKO] });
    const after = { ...before, spaces: [MAIN] };
    expect(spaceLeft(before, TOKO.id, after)).toBe("Toko Budi");
    expect(spaceLeft(before, MAIN.id, after)).toBeNull();
    expect(spaceLeft(before, TOKO.id, before)).toBeNull();
    expect(spaceLeft(before, TOKO.id, { ...after, username: "siti" })).toBeNull();
    expect(spaceLeft(null, null, after)).toBeNull();
  });

  it("the user's own words are only for the account and the space they were kept for", () => {
    const loss = { by: "budi", space: TOKO.id, title: "Ruang Toko Budi telah dihapus" };
    expect(ownLoss(loss, "budi", TOKO.id)).toBe(loss);
    expect(ownLoss(loss, "siti", TOKO.id)).toBeNull();
    expect(ownLoss(loss, "budi", BLOG.id)).toBeNull();
    expect(ownLoss(loss, "budi", null)).toBeNull();
    expect(ownLoss(null, "budi", TOKO.id)).toBeNull();
  });
});

describe("an app opened by its address", () => {
  const own = [TOKO, BLOG];
  const tick = () => new Promise((resolve) => setTimeout(resolve));

  it("shows the space of the app", async () => {
    const show = vi.fn();
    followApp(async () => ({ space: BLOG.id }), TOKO.id, own, show);
    await tick();
    expect(show.mock.calls).toEqual([[BLOG.id]]);
  });

  it("stays for an app of this space, of nobody known, or that cannot be read", async () => {
    const show = vi.fn();
    followApp(async () => ({ space: TOKO.id }), TOKO.id, own, show);
    followApp(async () => ({ space: "s0lain" }), TOKO.id, own, show);
    followApp(() => Promise.reject(new Error("Aplikasi tidak ditemukan.")), TOKO.id, own, show);
    await tick();
    expect(show).not.toHaveBeenCalled();
  });

  it("an answer that comes after leaving the page changes nothing", async () => {
    const show = vi.fn();
    const leave = followApp(async () => ({ space: BLOG.id }), TOKO.id, own, show);
    leave();
    await tick();
    expect(show).not.toHaveBeenCalled();
  });
});

describe("the active space", () => {
  const store = () => {
    const values = new Map<string, string>();
    return {
      getItem: (key: string) => values.get(key) ?? null,
      setItem: (key: string, value: string) => void values.set(key, value),
    };
  };
  const all = [MAIN, TOKO, BLOG];

  it("two tabs keep their own active space", () => {
    const browser = store();
    const tabs = [store(), store()].map((tab) =>
      spaceMemory(
        () => tab,
        () => browser,
      ),
    );
    const [a, b] = tabs as [(typeof tabs)[0], (typeof tabs)[0]];
    a.keep(TOKO.id);
    b.keep(BLOG.id);
    expect(a.choose(all)).toBe(TOKO.id);
    expect(b.choose(all)).toBe(BLOG.id);
    // A new tab opens the last choice, and keeps it when another tab chooses again.
    const own = store();
    const c = spaceMemory(
      () => own,
      () => browser,
    );
    expect(c.choose(all)).toBe(BLOG.id);
    a.keep(MAIN.id);
    expect(c.choose(all)).toBe(BLOG.id);
  });

  it("a space the user lost falls back to the first one", () => {
    const [tab, browser] = [store(), store()];
    const memory = spaceMemory(
      () => tab,
      () => browser,
    );
    memory.keep(BLOG.id);
    expect(memory.choose([MAIN, TOKO])).toBe(MAIN.id);
    expect(memory.choose([])).toBeNull();
  });

  it("works while the browser blocks its storage", () => {
    const blocked = () => {
      throw new Error("SecurityError");
    };
    const memory = spaceMemory(blocked, blocked);
    memory.keep(TOKO.id);
    expect(memory.choose(all)).toBe(TOKO.id);
  });

  it("opening an app of another own space switches to that space", () => {
    expect(spaceToOpen(TOKO.id, MAIN.id, all)).toBe(TOKO.id);
    expect(spaceToOpen(MAIN.id, MAIN.id, all)).toBeNull();
    expect(spaceToOpen("s00000", MAIN.id, all)).toBeNull();
    expect(spaceToOpen(null, MAIN.id, all)).toBeNull();
    // The panel itself is shown in the main space.
    expect(spaceToOpen("panel", TOKO.id, all)).toBe(MAIN.id);
  });

  it("after a switch, pages of an app of the old space give way to the app list", () => {
    for (const address of ["/apps/toko", "/apps/toko/env", "/backups/toko", "/apps/new?app=toko"])
      expect(placeAfterSwitch(address), address).toBe("/");
    expect(placeAfterSwitch("/apps/new?repo=101")).toBe("/apps/new");
    expect(placeAfterSwitch("/databases/dabcd1234/settings")).toBe("/databases");
    expect(placeAfterSwitch("/databases")).toBeNull();
    expect(placeAfterSwitch("/activity/jobs?job=20261222080000-bbb222")).toBe("/activity/jobs");
    for (const address of ["/", "/domains", "/backups", "/connections/storage", "/usage"])
      expect(placeAfterSwitch(address), address).toBeNull();
  });
});

describe("requests", () => {
  afterEach(() => {
    requestSpace(null);
    onSpaceLost(null);
    vi.unstubAllGlobals();
  });
  const answer = (status: number, body: object) => {
    const fetch = vi.fn(
      async (_path: string, _init: RequestInit) => new Response(JSON.stringify(body), { status }),
    );
    vi.stubGlobal("fetch", fetch);
    return () => new Headers(fetch.mock.calls.at(-1)?.[1].headers).get("x-space");
  };

  it("every request names the space of this tab, and none before there is one", async () => {
    const sent = answer(200, {});
    await getApp("toko");
    expect(sent()).toBeNull();
    requestSpace(TOKO.id);
    await getApp("toko");
    expect(sent()).toBe(TOKO.id);
  });

  it("changed modes name their app: before its first deployment nobody else knows whose domains they are", async () => {
    const fetch = vi.fn(async (_path: string, _init: RequestInit) => new Response("{}"));
    vi.stubGlobal("fetch", fetch);
    const modes = [{ domain: "toko.example.com", mode: "manual" as const }];
    await setDomainModes("toko", modes, "123456");
    const [path, init] = fetch.mock.calls[0] ?? [];
    expect(path).toBe("/api/domains/modes");
    expect(JSON.parse(String(init?.body))).toEqual({ app: "toko", modes, code: "123456" });
  });

  it("a space that no longer exists for this user is reported once per answer", async () => {
    const lost = vi.fn();
    onSpaceLost(lost);
    answer(404, { error: "Aplikasi tidak ditemukan." });
    await expect(getApp("toko")).rejects.toThrow();
    expect(lost).not.toHaveBeenCalled();
    answer(404, { error: "Ruang tidak ditemukan." });
    await expect(getUsage()).rejects.toThrow();
    expect(lost).toHaveBeenCalledTimes(1);
  });
});

describe("usage words", () => {
  it("below 90% neutral, from 90% a warning, from 100% what is refused and what to do", () => {
    const disk = (used: number) => quotaWords("disk", used, 1000, "member");
    expect(disk(899)).toEqual({ status: "ok", title: null, text: null });
    expect(disk(900)).toMatchObject({ status: "warn", title: "Disk hampir mencapai jatah" });
    expect(disk(1000)).toMatchObject({ status: "bad", title: "Jatah disk habis" });
    expect(disk(1000).text).toContain(
      "Deployment, pemulihan, impor, serta aplikasi dan database baru ditolak.",
    );
    expect(disk(900).text).toContain("impor, serta aplikasi dan database baru ditolak");
    expect(disk(1000).text).toContain("minta pengelola server");
    const memory = (used: number) => quotaWords("memory", used, 1000, "manager");
    expect(memory(899).title).toBeNull();
    expect(memory(950).status).toBe("warn");
    expect(memory(1000).text).toContain("aplikasi terbesar");
    expect(memory(1000).text).toContain("halaman Ruang");
  });

  it("without a quota, or without a measurement, nothing is claimed", () => {
    expect(quotaWords("disk", 5000, null, "member").title).toBeNull();
    expect(quotaWords("disk", null, 1000, "member").title).toBeNull();
  });

  it("CPU is the time used between two measurements", () => {
    const sample = (cpuUsec: number | null, at: number) => ({ cpuUsec, at });
    expect(cpuShare(sample(1_000_000, 0), sample(2_500_000, 10_000))).toBeCloseTo(0.15);
    expect(cpuShare(null, sample(1, 0))).toBeNull();
    expect(cpuShare(sample(null, 0), sample(1, 1000))).toBeNull();
    // The counter starts again with the unit.
    expect(cpuShare(sample(5_000_000, 0), sample(10, 10_000))).toBeNull();
  });
});

describe("the frame of every page", () => {
  const frame = (of: Session, active: string | null = of.spaces[0]?.id ?? null) =>
    renderToStaticMarkup(
      createElement(
        MemoryRouter,
        null,
        createElement(SessionProvider, {
          session: of,
          active,
          onSwitch: () => {},
          // biome-ignore lint/correctness/noChildrenProp: a .ts file has no JSX
          children: createElement(OverviewProvider, {
            // biome-ignore lint/correctness/noChildrenProp: a .ts file has no JSX
            children: createElement(Shell, { onLogout: () => {}, children: "isi" }),
          }),
        }),
      ),
    );

  it("the word Ruang and the switcher are absent with one space", () => {
    expect(frame(session())).not.toMatch(/ruang|aria-haspopup="menu"[^>]*space/i);
    expect(frame(session({ role: "member", spaces: [TOKO], shared: true }))).not.toContain(
      "Toko Budi",
    );
  });

  it("two spaces: the switcher names the active one", () => {
    const html = frame(session({ spaces: [MAIN, TOKO], shared: true }), TOKO.id);
    expect(html).toContain("Ganti ruang, sekarang Toko Budi");
    // On a phone the name of the product gives way to the switcher; its link keeps a name.
    expect(html).toMatch(
      /<a[^>]*class="brand"[^>]*aria-label="Shiplite"|<a[^>]*aria-label="Shiplite"[^>]*class="brand"/,
    );
  });

  it("a frozen space says so once on every page", () => {
    const frozen = { ...TOKO, frozen: true };
    const html = frame(session({ role: "member", spaces: [frozen], shared: true }));
    expect(html.match(/dibekukan/gi)).toHaveLength(1);
    expect(html).toContain("pengelola server");
  });
});

describe("pages that are not for everyone", () => {
  const page = (guard: () => React.ReactNode, address: string, of: Session) =>
    renderToStaticMarkup(
      createElement(
        MemoryRouter,
        { initialEntries: [address] },
        createElement(SessionProvider, {
          session: of,
          active: of.spaces[0]?.id ?? null,
          onSwitch: () => {},
          // biome-ignore lint/correctness/noChildrenProp: a .ts file has no JSX
          children: createElement(OverviewProvider, {
            // biome-ignore lint/correctness/noChildrenProp: a .ts file has no JSX
            children: createElement(
              Routes,
              null,
              createElement(
                Route,
                { element: createElement(guard) },
                createElement(Route, { path: "*", element: "isi halaman" }),
              ),
            ),
          }),
        }),
      ),
    );
  const nowhere = (role: Session["role"]) => session({ role, spaces: [], shared: true });

  it("a manager without a space is sent to Ruang, a member to the manager", () => {
    const manager = page(SpacePages, "/", nowhere("manager"));
    expect(manager).toContain('href="/spaces"');
    expect(manager).not.toMatch(/minta pengelola/i);
    expect(page(SpacePages, "/", nowhere("member"))).toMatch(/minta pengelola/i);
  });

  it("a manager without a space can follow the jobs of the server", () => {
    expect(page(SpacePages, "/activity/jobs", nowhere("manager"))).toBe("isi halaman");
    expect(page(SpacePages, "/activity", nowhere("manager"))).not.toContain("isi halaman");
    expect(page(SpacePages, "/activity/jobs", nowhere("member"))).not.toContain("isi halaman");
  });

  it("a frozen space cannot get an app, also by address", () => {
    const frozen = session({ spaces: [{ ...TOKO, frozen: true }], shared: true });
    expect(page(ActiveSpacePages, "/apps/new", frozen)).not.toContain("isi halaman");
    expect(page(ActiveSpacePages, "/apps/new", session())).toBe("isi halaman");
  });

  it("a page that is not in the menu does not exist", () => {
    expect(page(MenuPages, "/usage", session())).toContain("Halaman tidak ditemukan");
    expect(page(MenuPages, "/usage", session({ shared: true }))).toBe("isi halaman");
  });
});

it("an app of a frozen space is neither running nor in trouble", () => {
  const app = {
    name: "situs",
    type: "static",
    current: { release: "1", at: "2026-01-01T00:00:00Z" },
    lastCheck: { up: false },
    lastDeploy: { result: "failed" },
  } as unknown as AppInfo;
  expect(appStatus(app, true)).toEqual({ status: "off", label: "Dibekukan" });
  expect(isRunning(app, true)).toBe(false);
  expect(appStatus({ ...app, current: null }, true).label).toBe("Dibekukan");
  expect(appStatus(app, false).label).toBe("Tidak dapat diakses");
});

describe("apps that still run as before the update", () => {
  it("says that they are not separated yet, and names the quota only if there is one", () => {
    // A server with one space does not mention spaces.
    expect(restartEffect(false, false)).toBe(
      "belum dipisahkan dari aplikasi lain sampai dimulai ulang.",
    );
    expect(restartEffect(false, true)).toBe(
      "belum dipisahkan dari ruang lain sampai dimulai ulang.",
    );
    expect(restartEffect(true, true)).toBe(
      "belum masuk jatah atau belum dipisahkan dari ruang lain sampai dimulai ulang.",
    );
  });
});
