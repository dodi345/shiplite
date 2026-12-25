import { describe, expect, it } from "vitest";
import type { JobView, SpaceView } from "../../web/src/api";
import {
  AFTER_REMOVAL,
  appState,
  belowUse,
  changedLimits,
  freezeWaits,
  invitationText,
  LAST_BACKUP_COMPLETE,
  lastBackupText,
  leaveChoices,
  leftText,
  limitTexts,
  managersNow,
  panelAddress,
  quotaRequest,
  quotaWarning,
  REMOVAL_KEEPS,
  readLimits,
  removalEffects,
  restartsText,
  spaceState,
  startTexts,
  suggestFor,
  tooLarge,
  unattended,
  usageText,
} from "../../web/src/lib/space-words";

const LIMITS = { memoryMb: 476, diskMb: 10_240 };
/** 2 GB of RAM, 40 GB of disk. */
const SERVER = { memoryMb: 1980, diskMb: 40_000, reservedMemoryMb: 550 };
const app = (name: string, extra: Partial<SpaceView["apps"][number]> = {}) => ({
  name,
  status: "active",
  domains: [`${name}.example.com`],
  memory: 1,
  movePending: false,
  ...extra,
});
const space = (extra: Partial<SpaceView> = {}): SpaceView => ({
  id: "s3f9k2",
  name: "Toko Budi",
  createdAt: null,
  frozen: false,
  limits: LIMITS,
  apps: [app("kasir")],
  members: [{ id: 2, username: "budi", role: "member" }],
  usage: null,
  allowedDomains: [],
  lastBackup: null,
  ...extra,
});
const using = (memoryMb: number, diskMb: number) =>
  space({
    usage: {
      space: "s3f9k2",
      memoryMb,
      diskMb,
      cpuUsec: 1,
      diskAt: null,
      limits: LIMITS,
      pendingRestart: [],
    },
  });
const MAIN = space({ id: "main", name: "Utama", limits: null });

describe("quota in the form", () => {
  it("RAM is written in MB and disk in GB; empty means no quota", () => {
    expect(limitTexts(LIMITS)).toEqual({ memory: "476", disk: "10" });
    expect(limitTexts({ memoryMb: 512, diskMb: 14_950 })).toEqual({ memory: "512", disk: "14,6" });
    expect(limitTexts(null)).toEqual({ memory: "", disk: "" });
    expect(readLimits({ memory: " 512 ", disk: "2,5" })).toEqual({
      limits: { memoryMb: 512, diskMb: 2560 },
    });
    expect(readLimits({ memory: "", disk: " " })).toEqual({ limits: null });
  });

  it("names the field that is wrong; one of the two alone is not a quota", () => {
    expect(readLimits({ memory: "", disk: "5" })).toMatchObject({ field: "memory" });
    expect(readLimits({ memory: "512", disk: "" })).toMatchObject({ field: "disk" });
    for (const memory of ["0", "1.5", "banyak", "-1", "1e3"])
      expect(readLimits({ memory, disk: "5" })).toMatchObject({ field: "memory" });
    for (const disk of ["0", "0,0001", "x", "1,2,3"])
      expect(readLimits({ memory: "512", disk })).toMatchObject({ field: "disk" });
  });

  it("refuses what the engine refuses: too little to be of use, or more than the server has", () => {
    const read = (memory: string, disk: string) => readLimits({ memory, disk }, { server: SERVER });
    expect(read("128", "0,1")).toEqual({ limits: { memoryMb: 128, diskMb: 102 } });
    expect(read("1980", "39")).toEqual({ limits: { memoryMb: 1980, diskMb: 39_936 } });
    expect(read("127", "5")).toEqual({
      field: "memory",
      problem: "Jatah RAM paling sedikit 128 MB.",
    });
    expect(read("1981", "5")).toEqual({
      field: "memory",
      problem: "Jatah RAM paling banyak 1980 MB, yaitu seluruh RAM server.",
    });
    expect(read("512", "0,09")).toEqual({
      field: "disk",
      problem: "Jatah disk paling sedikit 0,1 GB.",
    });
    expect(read("512", "40")).toEqual({
      field: "disk",
      problem: "Jatah disk paling banyak 39 GB, yaitu seluruh disk server.",
    });
    // Its size is not known: the engine decides.
    expect(readLimits({ memory: "9999", disk: "900" }, { server: null })).toHaveProperty("limits");
    expect(readLimits({ memory: "64", disk: "5" }, { server: null })).toMatchObject({
      field: "memory",
    });
  });

  it("a field that was not touched keeps its exact figure", () => {
    const before = { memoryMb: 512, diskMb: 15_000 };
    const { disk } = limitTexts(before);
    expect(readLimits({ memory: "600", disk }, { server: SERVER, before })).toEqual({
      limits: { memoryMb: 600, diskMb: 15_000 },
    });
    expect(changedLimits([space({ limits: before })], { s3f9k2: { memory: "600", disk } })).toEqual(
      {
        s3f9k2: { memoryMb: 600, diskMb: 15_000 },
      },
    );
  });

  it("both or none: with one of the two empty the message says so", () => {
    for (const [memory, disk, field] of [
      ["", "5", "memory"],
      ["512", "", "disk"],
    ] as const)
      expect(readLimits({ memory, disk })).toEqual({
        field,
        problem: "Isi RAM dan disk, atau kosongkan keduanya untuk tanpa batas.",
      });
  });

  it("starts with an even share for the new space only; what exists stays as it is", () => {
    const suggested = { memoryMb: 476, diskMb: 10_700 };
    // Whole GB, rounded down: together they never pass the disk.
    expect(startTexts([MAIN, space()], suggested)).toEqual({
      main: { memory: "", disk: "" },
      s3f9k2: { memory: "476", disk: "10" },
      new: { memory: "476", disk: "10" },
    });
    // The figures of the server cannot be read.
    expect(startTexts([MAIN], null)).toEqual({
      main: { memory: "", disk: "" },
      new: { memory: "", disk: "" },
    });
  });

  it("offers an existing space the even share, or what it uses now plus 20% when that is more", () => {
    const suggested = { memoryMb: 476, diskMb: 10_700 };
    const offer = (memoryMb: number | null, diskMb: number | null, server = SERVER) =>
      suggestFor({ memoryMb, diskMb }, suggested, server);
    expect(offer(100, 100)).toEqual({ memory: "476", disk: "10" });
    // 701 × 1.2 = 841.2 MB; 12 300 × 1.2 = 14.41 GB: both rounded up.
    expect(offer(701, 12_300)).toEqual({ memory: "842", disk: "15" });
    // Never more than the engine takes, or less.
    expect(offer(1900, 39_000)).toEqual({ memory: "1980", disk: "39" });
    expect(suggestFor(null, { memoryMb: 100, diskMb: 50 }, SERVER)).toEqual({
      memory: "128",
      disk: "1",
    });
    expect(offer(null, null)).toEqual({ memory: "476", disk: "10" });
    expect(suggestFor({ memoryMb: 1, diskMb: 1 }, null, SERVER)).toBeNull();
  });

  it("says what a space uses now, and warns when a quota is not above that", () => {
    const usage = { memoryMb: 456, diskMb: 3072 };
    expect(usageText(usage)).toBe("Sekarang memakai RAM 456 MB dan disk 3,0 GB.");
    expect(usageText({ memoryMb: 456, diskMb: null })).toBe("Sekarang memakai RAM 456 MB.");
    expect(usageText(null)).toBe("Pemakaian sekarang belum dapat dibaca.");
    expect(belowUse({ memoryMb: 457, diskMb: 3073 }, usage)).toBeNull();
    expect(belowUse(null, usage)).toBeNull();
    expect(belowUse({ memoryMb: 128, diskMb: 100 }, null)).toBeNull();
    expect(belowUse({ memoryMb: 456, diskMb: 9999 }, usage)).toMatch(
      /^Jatah RAM .*456 MB.*langsung.*menghentikan aplikasi/,
    );
    expect(belowUse({ memoryMb: 999, diskMb: 1024 }, usage)).toMatch(
      /^Jatah disk .*3,0 GB.*ditolak/,
    );
    expect(belowUse({ memoryMb: 999, diskMb: 1024 }, usage)).toContain(
      "Deployment, pemulihan, impor, serta aplikasi dan database baru akan ditolak.",
    );
    expect(belowUse({ memoryMb: 200, diskMb: 1024 }, usage)).toMatch(/Jatah RAM .*Jatah disk /);
  });

  it("limits nothing unless that is chosen: no quota is sent, also not one typed before", () => {
    const typed = {
      new: { memory: "476", disk: "10" },
      main: { memory: "900", disk: "20" },
      s3f9k2: limitTexts(LIMITS),
    };
    const off = quotaRequest(false, [MAIN, space()], typed);
    expect(off).toEqual({});
    expect(Object.keys(off)).toEqual([]);
    expect(quotaRequest(true, [MAIN, space()], typed)).toEqual({
      limits: { memoryMb: 476, diskMb: 10_240 },
      limitsOf: { main: { memoryMb: 900, diskMb: 20_480 } },
    });
    // On, but nothing filled in for the main space: it stays without a limit.
    const own = { ...typed, main: { memory: "", disk: "" } };
    expect(quotaRequest(true, [MAIN, space()], own)).toEqual({
      limits: { memoryMb: 476, diskMb: 10_240 },
    });
    const none = { ...own, new: { memory: "", disk: "" } };
    expect(quotaRequest(true, [MAIN], none)).toEqual({});
  });

  it("sends only what was changed, so a rounded figure does not change a quota by itself", () => {
    const odd = space({ limits: { memoryMb: 512, diskMb: 15_000 } });
    const spaces = [MAIN, odd];
    const typed = { main: limitTexts(null), s3f9k2: limitTexts(odd.limits) };
    expect(changedLimits(spaces, typed)).toEqual({});
    expect(changedLimits(spaces, { ...typed, main: { memory: "900", disk: "10" } })).toEqual({
      main: { memoryMb: 900, diskMb: 10_240 },
    });
    expect(changedLimits(spaces, { ...typed, s3f9k2: { memory: "", disk: "" } })).toEqual({
      s3f9k2: null,
    });
  });
});

describe("quotas together", () => {
  it("no warning while they fit beside the system, also when some have no quota", () => {
    expect(quotaWarning([LIMITS, LIMITS, LIMITS], SERVER)).toBeNull();
    expect(quotaWarning([null, LIMITS], SERVER)).toBeNull();
    expect(quotaWarning([{ memoryMb: 9999, diskMb: 1 }], null)).toBeNull();
  });

  it("more RAM or disk than the server has is a warning with both figures", () => {
    const ram = quotaWarning([LIMITS, { memoryMb: 1024, diskMb: 1 }], SERVER);
    expect(ram?.title).toBe("Jumlah jatah RAM melebihi kemampuan server");
    expect(ram?.text).toContain("1,5 GB");
    expect(ram?.text).toContain("1,4 GB");
    expect(ram?.text).toContain("tetap dapat menyimpannya");
    const disk = quotaWarning([{ memoryMb: 1, diskMb: 50_000 }], SERVER);
    expect(disk?.title).toBe("Jumlah jatah disk melebihi kemampuan server");
  });

  it("says of one space that its stored quota is larger than the server, and what is allowed", () => {
    expect(tooLarge(LIMITS, SERVER)).toBeNull();
    expect(tooLarge(null, SERVER)).toBeNull();
    expect(tooLarge({ memoryMb: 9999, diskMb: 1 }, null)).toBeNull();
    expect(tooLarge({ memoryMb: 1980, diskMb: 40_000 }, SERVER)).toBeNull();
    expect(tooLarge({ memoryMb: 1981, diskMb: 1000 }, SERVER)).toBe(
      "Turunkan jatah RAM ruang ini menjadi paling banyak 1980 MB.",
    );
    expect(tooLarge({ memoryMb: 512, diskMb: 40_001 }, SERVER)).toBe(
      "Turunkan jatah disk ruang ini menjadi paling banyak 39 GB.",
    );
    expect(tooLarge({ memoryMb: 4096, diskMb: 90_000 }, SERVER)).toBe(
      "Turunkan jatah RAM ruang ini menjadi paling banyak 1980 MB dan jatah disk menjadi paling banyak 39 GB.",
    );
    const large = { ...using(1, 1), limits: { memoryMb: 4096, diskMb: 1000 } };
    expect(spaceState(large, SERVER)).toMatchObject({
      status: "warn",
      label: "Jatah melebihi server",
      text: expect.stringContaining("1980 MB"),
    });
    // What stops now goes first.
    const stopped = { ...large, apps: [app("a", { status: "failed" })] };
    expect(spaceState(stopped, SERVER).label).toBe("1 aplikasi berhenti");
  });

  it("the smallest proposal does not fit: says that the server is too small for so many", () => {
    const small = { memoryMb: 900, diskMb: 20_000, reservedMemoryMb: 550 };
    const least = { memoryMb: 128, diskMb: 5000 };
    expect(quotaWarning([least, least, least], small)?.title).toBe(
      "Server ini terlalu kecil untuk 3 ruang",
    );
    // A quota that someone chose is not the fault of the server.
    expect(quotaWarning([least, { memoryMb: 700, diskMb: 1 }], small)?.title).toBe(
      "Jumlah jatah RAM melebihi kemampuan server",
    );
  });
});

describe("state of a space", () => {
  it.each([
    [using(100, 100), "ok", "Normal"],
    [using(440, 100), "warn", "RAM hampir habis"],
    [using(100, 9500), "warn", "Disk hampir habis"],
    [using(480, 9500), "bad", "Jatah RAM habis"],
    [using(440, 10_240), "bad", "Jatah disk habis"],
    [space({ apps: [app("a", { status: "failed" }), app("b")] }), "bad", "1 aplikasi berhenti"],
    [space({ frozen: true, apps: [app("a", { status: "inactive" })] }), "off", "Dibekukan"],
    [using(1, 1), "ok", "Normal"],
    // Against a quota "Normal" would be a guess; a stopped app is known all the same.
    [space({ usage: null }), "off", "Belum diketahui"],
    // Without a quota there is nothing to compare, and nothing missing.
    [space({ usage: null, limits: null }), "ok", "Normal"],
    [{ ...using(9999, 99_999), limits: null }, "ok", "Normal"],
    [space({ members: [] }), "warn", "Tanpa anggota"],
    [space({ members: [], frozen: true }), "off", "Dibekukan"],
    // Someone was invited to a new space: that is how it starts.
    [{ ...using(1, 1), members: [], apps: [] }, "ok", "Normal"],
    [space({ usage: null, apps: [app("a", { status: "failed" })] }), "bad", "1 aplikasi berhenti"],
  ] as [SpaceView, string, string][])("%#: the most important one", (view, status, label) => {
    expect(spaceState(view)).toMatchObject({ status, label });
  });

  it("says what a full quota does and what a manager can do, and nothing when all is well", () => {
    expect(spaceState(using(1, 1)).text).toBeNull();
    expect(spaceState(using(1, 10_240)).text).toContain(
      "Deployment, pemulihan, impor, serta aplikasi dan database baru di ruang ini ditolak.",
    );
    expect(spaceState(using(480, 1)).text).toContain("menghentikan aplikasi terbesar");
  });

  it("an app: from what space-list tells", () => {
    expect(appState(app("a"), false).label).toBe("Berjalan");
    expect(appState(app("a", { status: "activating" }), false).label).toBe("Sedang dimulai");
    expect(appState(app("a", { status: "failed" }), false)).toEqual({
      status: "bad",
      label: "Tidak berjalan",
    });
    // Without a service: a site, or not deployed yet.
    expect(appState(app("a", { status: null }), false).label).toBe("Situs statis");
    expect(appState(app("a", { status: null, domains: [] }), false).label).toBe(
      "Menunggu deployment",
    );
    expect(appState(app("a", { status: "inactive" }), true).label).toBe("Dibekukan");
  });
});

describe("a member leaves", () => {
  const ids = (view: SpaceView, others: number) => leaveChoices(view, others).map(({ id }) => id);

  it("freeze, move or remove, each with what it does", () => {
    const choices = leaveChoices(space(), 1);
    expect(choices.map(({ id }) => id)).toEqual(["freeze", "move", "remove"]);
    const [freeze, move, remove] = choices.map(({ text }) => text);
    expect(freeze).toMatch(/berhenti.*data.*tetap/i);
    expect(move).toMatch(/dibekukan.*ruang lain/i);
    expect(remove).toMatch(/permanen/i);
  });

  it("nothing to move without apps or without another space", () => {
    expect(ids(space({ apps: [] }), 1)).toEqual(["freeze", "remove"]);
    expect(ids(space(), 0)).toEqual(["freeze", "remove"]);
  });

  it("a frozen space stays frozen", () => {
    const [first] = leaveChoices(space({ frozen: true }), 1);
    expect(first).toMatchObject({ id: "freeze", title: "Biarkan dibekukan" });
  });
});

it("a space without members needs attention only while its apps can run", () => {
  const empty = { apps: [app("kasir")], members: [], frozen: false };
  expect(unattended(empty)).toBe(true);
  expect(unattended({ ...empty, frozen: true })).toBe(false);
  expect(unattended({ ...empty, apps: [] })).toBe(false);
  expect(unattended({ ...empty, members: [{ id: 2, username: "budi", role: "member" }] })).toBe(
    false,
  );
});

describe("until when the apps of a space are backed up", () => {
  const apps = [app("kasir")];
  it.each([
    [[], null, null],
    [apps, null, "Ada aplikasi yang belum memiliki cadangan."],
    [
      apps,
      "2026-12-22T20:00:00.000Z",
      /^Semua aplikasi memiliki cadangan\. Yang paling lama dari .*2026/,
    ],
  ] as const)("%#", (list, lastBackup, expected) => {
    const text = lastBackupText({ apps: [...list], lastBackup });
    if (expected instanceof RegExp) expect(text).toMatch(expected);
    else expect(text).toBe(expected);
  });
});

describe("who is a manager, before the server is shared", () => {
  const user = (id: number, username: string, role: "manager" | "member" = "manager") => ({
    id,
    username,
    role,
  });

  it("nothing with a single account", () => {
    expect(
      managersNow({ spaces: [space({ members: [user(1, "admin")] })], withoutSpace: [] }),
    ).toBeNull();
    expect(managersNow({ spaces: [], withoutSpace: [] })).toBeNull();
  });

  it("names every manager, also one without a space, and each only once", () => {
    const admin = user(1, "admin");
    expect(
      managersNow({
        spaces: [space({ members: [admin, user(2, "budi")] }), space({ members: [admin] })],
        withoutSpace: [user(3, "siti")],
      }),
    ).toBe("Akun admin, budi, dan siti adalah pengelola server dan dapat mengurus semua ruang.");
  });

  it("does not name members", () => {
    const members = [user(1, "admin"), user(2, "budi", "member")];
    expect(managersNow({ spaces: [space({ members })], withoutSpace: [] })).toBe(
      "Akun admin adalah pengelola server dan dapat mengurus semua ruang.",
    );
  });
});

describe("what a freeze waits for", () => {
  const running = (type: string, target: string | null = null) => ({ type, target }) as JobView;
  const here = { id: "s3f9k2", name: "Toko Budi", apps: [app("kasir")] };

  it("nothing but work on this space and a move of its own apps", () => {
    for (const type of ["backup-now", "app-exec", "backup-restore", "runtime-update", "app-remove"])
      expect(freezeWaits([running(type, "kasir")], here), type).toBe(false);
    expect(freezeWaits([], here)).toBe(false);
    expect(freezeWaits([running("app-move", "blog")], here)).toBe(false);
    expect(freezeWaits([running("app-move", "kasir")], here)).toBe(true);
    for (const type of ["space-freeze", "space-unfreeze", "space-remove"]) {
      for (const target of ["Toko Budi", "s3f9k2"])
        expect(freezeWaits([running("backup-now"), running(type, target)], here), type).toBe(true);
      // The removal of another space can take hours.
      expect(freezeWaits([running(type, "Blog")], here), type).toBe(false);
    }
  });
});

describe("after someone left", () => {
  const left = (extra: Partial<Parameters<typeof leftText>[0]> = {}) =>
    leftText({
      username: "budi",
      space: "Toko Budi",
      self: false,
      rest: ["siti"],
      choice: null,
      hasOther: false,
      ...extra,
    });

  it("others remain: connections and keys, and the account that is still there", () => {
    const { title, text } = left();
    expect(title).toBe("budi telah dikeluarkan");
    expect(text).toMatch(/Minta siti memeriksa Sambungan.*budi/);
    expect(text).toContain("Akun budi masih ada");
    expect(left({ hasOther: true }).text).not.toContain("masih ada");
  });

  it("nothing left to do: no text, so a short message is enough", () => {
    expect(left({ choice: "freeze", rest: [], hasOther: true }).text).toBeNull();
    expect(left({ choice: "move", rest: [], hasOther: true }).text).toContain("satu per satu");
  });

  it("oneself: one message that also says why other pages change, never about deleting one's own account", () => {
    const self = left({ username: "siti", self: true, rest: ["budi"] });
    expect(self.title).toBe("Anda tidak lagi menjadi anggota Toko Budi");
    expect(self.text).toMatch(/Minta budi memeriksa Sambungan.*Anda/);
    expect(self.text).not.toMatch(/Hapus di Pengaturan|siti/);
    expect(left({ self: true, choice: "freeze", rest: [], hasOther: true }).text).toBe(
      "Halaman lain sekarang menampilkan ruang Anda yang lain.",
    );
    expect(left({ self: true, choice: "freeze", rest: [] }).text).toBe(
      "Anda belum menjadi anggota ruang lain.",
    );
  });
});

describe("removing a space", () => {
  it("names the apps, the connections and what stays", () => {
    const effects = removalEffects(space({ apps: [app("kasir"), app("situs")] })).join("\n");
    expect(effects).toContain("kasir dan situs");
    expect(effects).toMatch(/data dan variabel/);
    expect(effects).toMatch(/GitHub, Cloudflare/);
    expect(effects).toMatch(/budi/);
    expect(effects).toContain("Database yang dibuat di ruang ini");
    expect(removalEffects(space({ apps: [], members: [] })).join("\n")).not.toMatch(
      /undefined|budi/,
    );
  });

  it("says that DNS records go too, and what is kept", () => {
    expect(removalEffects(space()).join("\n")).toContain("Record DNS yang dibuat Shiplite");
    // Without apps there are none.
    expect(removalEffects(space({ apps: [] })).join("\n")).not.toContain("DNS");
    for (const part of [
      "cadangan yang sudah ada",
      "bucket",
      "repositori GitHub",
      "GitHub App",
      "database yang dihubungkan beserta isinya",
    ])
      expect(REMOVAL_KEEPS).toContain(part);
    expect(LAST_BACKUP_COMPLETE).toContain("semua database yang dibuat di ruang ini");
    // The panel shows no backups of databases it has never had.
    expect(AFTER_REMOVAL).toContain("melalui terminal, sebagai database baru");
  });

  it("many apps are counted, not listed", () => {
    const many = Array.from({ length: 7 }, (_, i) => app(`app${i}`));
    expect(removalEffects(space({ apps: many }))[0]).toContain("7 aplikasi");
  });
});

describe("invitation", () => {
  const doors = { domain: "panel.example.com", ip: "192.0.2.10", ipOpen: true };
  it("prefers the domain, then the address in use, and never localhost", () => {
    expect(panelAddress(doors, "http://localhost:4600")).toBe("https://panel.example.com");
    expect(panelAddress({ ...doors, domain: null }, "https://a.trycloudflare.com")).toBe(
      "https://a.trycloudflare.com",
    );
    expect(panelAddress({ ...doors, domain: null }, "http://127.0.0.1:4600")).toBe(
      "https://192.0.2.10",
    );
    expect(
      panelAddress({ domain: null, ip: "192.0.2.10", ipOpen: false }, "http://localhost"),
    ).toBe(null);
    expect(panelAddress(null, "http://localhost")).toBeNull();
  });

  it("has the address, the code, its end and what to prepare", () => {
    const text = invitationText({
      space: "Toko Budi",
      username: "budi",
      code: "ABCD-EFGH",
      until: "23 Des 2026, 13.00",
      address: "https://panel.example.com",
    });
    for (const part of [
      "https://panel.example.com/setup",
      "ABCD-EFGH",
      "23 Des 2026, 13.00",
      "Toko Budi",
      "budi",
      "GitHub",
    ])
      expect(text).toContain(part);
    const unknown = { space: "a", username: "b", code: "c", until: "d", address: null };
    expect(invitationText(unknown)).toContain("alamat panel");
  });
});

describe("runtime update", () => {
  const spaces = [
    space({ id: "main", name: "Utama", apps: [app("toko"), app("blog")] }),
    space({ apps: [app("kasir")] }),
  ];
  it("counts per space what will be restarted", () => {
    expect(restartsText(["toko", "blog", "kasir"], spaces)).toBe(
      "3 aplikasi dimulai ulang satu per satu: 2 di Utama dan 1 di Toko Budi.",
    );
    expect(restartsText(["kasir"], spaces)).toBe("1 aplikasi dimulai ulang: 1 di Toko Budi.");
  });
  it("an app of no known space is not hidden", () => {
    expect(restartsText(["kasir", "panel"], spaces)).toBe(
      "2 aplikasi dimulai ulang satu per satu: 1 di Toko Budi dan 1 lainnya.",
    );
  });
});
