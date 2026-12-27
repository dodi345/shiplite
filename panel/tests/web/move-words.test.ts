import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { ApiError, type JobView, type MovePlan } from "../../web/src/api";
import { jobEnd } from "../../web/src/lib/job-result";
import {
  finishState,
  mayFinishMove,
  moveEffects,
  moveNextSteps,
  moveOutcome,
  moveRefusal,
  moveTargets,
  NO_ROOM,
  readOutcome,
} from "../../web/src/lib/move-words";

const engine = readFileSync(new URL("../../../engine/lib/space-admin.js", import.meta.url), "utf8");
const names = { app: "kasir", from: "Utama", to: "Toko Budi" };
const plan = (extra: Partial<MovePlan> = {}): MovePlan => ({
  repo: "none",
  domains: [],
  backups: "none",
  diskOk: true,
  deployed: true,
  notes: [],
  ...extra,
});
const effects = (extra: Partial<MovePlan> = {}) => moveEffects(plan(extra), names).join("\n");

describe("where an app can go", () => {
  const space = (id: string, frozen = false) => ({ id, name: id, frozen });
  it("to every other space of the user that is not frozen", () => {
    const own = [space("main"), space("a"), space("b", true)];
    expect(moveTargets(own, "main").map(({ id }) => id)).toEqual(["a"]);
    expect(moveTargets(own, "a").map(({ id }) => id)).toEqual(["main"]);
    expect(moveTargets([space("main")], "main")).toEqual([]);
  });
});

describe("what a move changes", () => {
  it("always says who gains and who loses access, one restart and the key", () => {
    const text = effects();
    expect(text).toMatch(/Anggota ruang Toko Budi .*data.*variabel/);
    expect(text).toMatch(/Anggota ruang Utama .*tidak lagi/);
    expect(text).toContain("dimulai ulang satu kali");
    expect(text).toMatch(/[Kk]unci deployment/);
  });
  it("does not promise a restart for an app that never ran", () => {
    expect(effects({ deployed: false })).not.toContain("dimulai ulang");
    expect(effects({ deployed: false })).toMatch(/domain.*pilih lagi/i);
  });
  it("names the repository only if there is one", () => {
    expect(effects()).not.toMatch(/repositori GitHub/i);
    expect(effects({ repo: "kept" })).toMatch(/tetap terhubung/);
  });
  it("says how a repository that came loose is connected again, as the engine does", () => {
    const text = effects({ repo: "unlinked" });
    expect(text).toMatch(/terlepas.*hubungkan GitHub di ruang Toko Budi.*pengelola server/);
    expect(text).toContain("sudo shiplite github-link kasir pemilik/repo");
    expect(engine).toMatch(/pengelola server menjalankan: sudo shiplite github-link \$\{app\}/);
    expect(engine).not.toContain("pilih repositorinya");
  });
  it("does not advise to connect a repository again that other apps keep in the old space", () => {
    const text = effects({ repo: "unlinked", repoShared: true });
    expect(text).toMatch(
      /terlepas.*aplikasi lain di ruang Utama.*Deployment dari GitHub tetap berjalan/,
    );
    expect(text).not.toContain("github-link");
    expect(moveOutcome(plan({ repo: "unlinked", repoShared: true })).unlinked).toBe(false);
  });
  it("warns that the old repository and key still reach the app and its data", () => {
    for (const repo of ["none", "kept", "unlinked"] as const)
      expect(effects({ repo })).toMatch(/repositori lama.*tetap dapat men-deploy.*membaca datanya/);
  });
  it("names the databases that go along, and that their backups stay behind", () => {
    const databases: NonNullable<MovePlan["databases"]> = [
      { id: "dtoko0001", name: "toko", engine: "postgres", bytes: 1 },
      { id: "dtoko0002", name: "gudang", engine: "mariadb", bytes: null },
    ];
    const text = effects({ databases, backups: "kept-at-old" });
    expect(text).toContain("Database toko dan gudang ikut pindah");
    expect(text).toMatch(/Cadangan lama aplikasi dan databasenya tetap di penyimpanan ruang Utama/);
    // Without databases, and with an older engine.
    for (const none of [[], undefined])
      expect(effects(none && { databases: none })).not.toMatch(/database/i);
  });
  it("knows the refusal for a full space, with and without databases", () => {
    expect(moveRefusal(`${NO_ROOM} beserta databasenya`)).toBe(moveRefusal(NO_ROOM));
  });
  it("says of a database that other apps use too what can be done, in the words of the engine", () => {
    expect(
      moveRefusal(
        'database "toko" juga dipakai aplikasi kasir; pindahkan database itu ke aplikasi masing-masing atau lepas tautannya dahulu',
      ),
    ).toBe(
      'Database "toko" juga dipakai aplikasi kasir; pindahkan database itu ke aplikasi masing-masing atau lepas tautannya dahulu.',
    );
  });
  it("names only the domains that become manual", () => {
    const domains: MovePlan["domains"] = [
      { domain: "a.example.com", mode: "manual" },
      { domain: "b.example.com", mode: "kept" },
    ];
    expect(effects({ domains })).toContain("a.example.com");
    expect(effects({ domains })).not.toContain("b.example.com");
    expect(effects({ domains: [{ domain: "b.example.com", mode: "kept" }] })).not.toMatch(/DNS/);
  });
  it("says where the old backups stay", () => {
    expect(effects()).not.toMatch(/[Cc]adangan/);
    expect(effects({ backups: "kept-at-old" })).toMatch(/Cadangan lama tetap .*ruang Utama/);
  });
});

describe("after the move", () => {
  const steps = (extra: Partial<MovePlan>) =>
    moveNextSteps(moveOutcome(plan(extra)), "kasir").map(({ to }) => to);
  it("always advises a new deployment key", () => {
    expect(steps({})).toEqual(["/apps/kasir/settings#github"]);
  });
  it("leads to what came loose", () => {
    expect(
      steps({ repo: "unlinked", domains: [{ domain: "a.example.com", mode: "manual" }] }),
    ).toEqual(["/connections/github", "/domains", "/apps/kasir/settings#github"]);
  });
  it("shows nothing for a visit that is not the end of a move", () => {
    for (const state of [null, undefined, {}, "x", { moved: true }, { moved: { repo: 1 } }])
      expect(readOutcome(state)).toBeNull();
    const moved = moveOutcome(plan({ repo: "unlinked" }));
    expect(readOutcome({ moved })).toEqual({ unlinked: true, manual: false });
  });
});

describe("a refusal", () => {
  it("says what to do, for texts the engine really writes", () => {
    for (const text of [
      "aplikasi sudah berada di ruang itu",
      "ruang tujuan sedang dibekukan",
      "jatah disk ruang tujuan tidak cukup untuk aplikasi ini",
    ]) {
      expect(engine).toContain(text);
      expect(moveRefusal(text)).not.toBe(`${text}.`);
      expect(moveRefusal(text)).toMatch(/^[A-Z].+\.$/s);
    }
    expect(moveRefusal("ruang tujuan sedang dibekukan")).toMatch(/pengelola server/);
  });
  it("keeps any other text of the engine", () => {
    const text = "domain a.example.com tidak dapat dipakai; hubungi pengelola server";
    expect(moveRefusal(text)).toBe(`D${text.slice(1)}.`);
  });
});

const job = (extra: Partial<JobView>): JobView => ({
  id: "1",
  type: "app-move",
  target: "kasir",
  actor: "siti",
  startedAt: "2026-12-23T01:00:00.000Z",
  finishedAt: "2026-12-23T01:01:00.000Z",
  status: "failed",
  error: null,
  ...extra,
});

describe("a move that did not end well", () => {
  const AFTER =
    "aplikasi sudah pindah, tetapi penyelesaiannya gagal; jalankan pemindahan sekali lagi";
  it("says that the app has moved when the engine says so", () => {
    expect(engine).toContain(AFTER);
    const end = jobEnd(job({ error: AFTER }));
    expect(end).toMatchObject({ status: "warn", state: "Sudah pindah, tetapi belum selesai" });
    expect(end.description).toContain("Selesaikan pemindahan");
  });
  it("does not know where the app is after an interruption", () => {
    for (const broken of [
      job({ status: "lost" }),
      job({ error: "melewati batas waktu" }),
      job({ error: "pekerjaan terhenti tanpa hasil" }),
    ]) {
      const end = jobEnd(broken);
      expect(end.status).toBe("warn");
      expect(end.description).toMatch(/mungkin sudah pindah/);
      expect(end.description).toContain("Selesaikan pemindahan");
    }
  });
  it("is a plain failure if the engine refused before anything changed", () => {
    const text = "jatah disk ruang tujuan tidak cukup untuk aplikasi ini";
    expect(jobEnd(job({ error: text }))).toMatchObject({ status: "bad", state: "Gagal" });
    expect(jobEnd(job({ error: text })).description).toBe(moveRefusal(text));
  });
  it("leads to a place that every reader can reach", () => {
    for (const end of [jobEnd(job({ error: AFTER })), jobEnd(job({ status: "lost" }))]) {
      // Who sees the app: its settings. A manager who does not: the page of the space.
      expect(end.description).toMatch(/Pengaturan aplikasi/);
      expect(end.description).toMatch(/[Pp]engelola server .*halaman ruang/);
    }
  });
});

describe("who is offered to finish an interrupted move", () => {
  const may = (movePending: boolean | undefined, role: "manager" | "member", spaces: number) =>
    mayFinishMove({ movePending }, { role, spaces: Array(spaces).fill({}) });
  it("a manager, whatever spaces they are in", () => {
    for (const spaces of [0, 1, 2]) expect(may(true, "manager", spaces)).toBe(true);
  });
  it("a member of several spaces, because it takes both", () => {
    expect(may(true, "member", 2)).toBe(true);
    expect(may(true, "member", 1)).toBe(false);
  });
  it("nobody without an interrupted move, or with an engine that does not tell", () => {
    for (const pending of [false, undefined])
      for (const role of ["manager", "member"] as const) expect(may(pending, role, 2)).toBe(false);
  });

  const refusal = (status: number, text: string) => finishState(new ApiError(status, text));
  it("the server has the last word", () => {
    expect(finishState(plan())).toEqual({ problem: null });
    expect(finishState(plan({ diskOk: false }))?.problem).toMatch(/Jatah disk/);
    // A member who is not in the space it came from; and finished in the meantime.
    expect(refusal(404, "aplikasi tidak ditemukan")).toBeNull();
    expect(refusal(424, "aplikasi sudah berada di ruang itu")).toBeNull();
  });
  it("a reason not to finish it now is shown, and no answer is not such a reason", () => {
    expect(refusal(424, "ruang tujuan sedang dibekukan")?.problem).toMatch(/dibekukan/);
    expect(refusal(502, "panel tidak menjawab")).toEqual({ problem: null });
    expect(finishState(new TypeError("fetch failed"))).toEqual({ problem: null });
  });
});
