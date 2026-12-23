import { describe, expect, it } from "vitest";
import { jobView, makePanel } from "./panel.js";

const ID = "20261222100000-abc123";
const LOCKED = {
  status: 423,
  body: {
    error: "Masukkan kode 2FA untuk membuka Variabel dan Perintah aplikasi ini.",
    locked: true,
  },
};
const execJob = (extra: Record<string, unknown> = {}) => jobView({ type: "app-exec", ...extra });
const chunk = (job: unknown, text = "isi-log") => ({ job, text, offset: 7, truncated: false });

describe("perintah sekali jalan", () => {
  it("perintah lengkap dicatat di audit (berhasil maupun gagal) dan diteruskan ke agent", async () => {
    const panel = makePanel();
    panel.store.unlock(panel.token, "tools");
    panel.state.answers["job-start"] = execJob();
    const command = `node cli.js --nama "a b" ${"x".repeat(400)}`;
    expect(await panel.send("POST", "/api/apps/tools/exec", { command })).toEqual({
      status: 200,
      body: { job: execJob() },
    });
    expect(panel.state.calls).toEqual([
      {
        op: "job-start",
        type: "app-exec",
        name: "tools",
        args: { command },
        spaces: ["main", "panel"],
        actor: "admin",
      },
    ]);
    expect(panel.audits()).toMatchObject([
      { action: "app-exec", target: "tools", ok: true, detail: command },
    ]);
    expect(panel.store.ownsExecJob(panel.token, ID)).toBe(true);

    panel.state.failures["job-start"] = "Pekerjaan lain sedang berjalan: backup-now";
    expect((await panel.send("POST", "/api/apps/tools/exec", { command })).status).toBe(424);
    expect(panel.audits()[0]).toMatchObject({ ok: false });
    expect(panel.audits()[0]?.detail).toContain(command);
    expect(panel.audits()[0]?.detail).toContain("Pekerjaan lain sedang berjalan");
  });

  it("perintah kosong atau lebih dari 2000 karakter → 400", async () => {
    const panel = makePanel();
    panel.store.unlock(panel.token, "tools");
    for (const command of ["", "   ", "x".repeat(2001), 5])
      expect((await panel.send("POST", "/api/apps/tools/exec", { command })).status).toBe(400);
    expect(panel.state.calls).toEqual([]);
  });
});

describe("log pekerjaan", () => {
  it("log app-exec: sesi lain 423 tanpa teks; pemulai boleh selama berjalan, tidak setelah selesai; daftar tetap tampil", async () => {
    const panel = makePanel();
    const other = panel.signIn();
    panel.store.rememberExecJob(panel.token, ID);
    const read = (session?: string) => {
      panel.state.now += 1000;
      return panel.send("GET", `/api/jobs/${ID}?offset=0`, undefined, session);
    };
    panel.state.answers["job-get"] = chunk(execJob());
    expect(await read(other)).toEqual(LOCKED);
    expect(await read()).toEqual({ status: 200, body: chunk(execJob()) });

    const done = execJob({ status: "ok" });
    panel.state.answers["job-get"] = chunk(done);
    expect(await read()).toEqual(LOCKED);
    panel.state.answers["job-list"] = [done];
    expect((await panel.send("GET", "/api/jobs", undefined, other)).body).toEqual([done]);

    panel.store.unlock(panel.token, "words");
    expect(await read()).toEqual(LOCKED);
    panel.store.unlock(panel.token, "tools");
    expect((await read()).status).toBe(200);
    expect(await read(other)).toEqual(LOCKED);
  });

  it("log jenis lain dapat dibaca setiap sesi", async () => {
    const panel = makePanel();
    panel.state.answers["job-get"] = chunk(jobView({ status: "ok" }));
    expect((await panel.send("GET", `/api/jobs/${ID}`)).body.text).toBe("isi-log");
    expect(panel.state.calls).toEqual([
      { op: "job-get", id: ID, offset: 0, spaces: ["main", "panel"], actor: "admin" },
    ]);
  });

  it("jawaban agent tanpa jenis pekerjaan ditolak, teksnya tidak diteruskan", async () => {
    const panel = makePanel();
    panel.state.answers["job-get"] = { text: "isi-log" };
    const res = await panel.send("GET", `/api/jobs/${ID}`);
    expect(res.status).toBe(424);
    expect(JSON.stringify(res.body)).not.toContain("isi-log");
  });

  it("permintaan dengan id dan offset sama dalam 900 ms memanggil agent sekali; izin tetap diperiksa per permintaan", async () => {
    const panel = makePanel();
    const other = panel.signIn();
    panel.store.unlock(panel.token, "tools");
    let release = () => {};
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    panel.state.answers["job-get"] = async () => {
      await gate;
      return chunk(execJob());
    };
    const read = (offset: number, session?: string) =>
      panel.send("GET", `/api/jobs/${ID}?offset=${offset}`, undefined, session);
    // Yang masih menunggu agent dipakai bersama, walau sudah lebih dari 900 ms.
    const first = read(0);
    await new Promise((resolve) => setTimeout(resolve, 5));
    panel.state.now += 5000;
    const second = read(0);
    const stranger = read(0, other);
    await new Promise((resolve) => setTimeout(resolve, 5));
    release();
    expect([(await first).status, (await second).status]).toEqual([200, 200]);
    expect(await stranger).toEqual(LOCKED);
    expect(panel.state.calls).toHaveLength(1);

    await read(7);
    expect(panel.state.calls).toHaveLength(2);
    panel.state.now += 899;
    await read(7);
    expect(await read(7, other)).toEqual(LOCKED);
    expect(panel.state.calls).toHaveLength(2);
    panel.state.now += 1;
    await read(7);
    expect(panel.state.calls).toHaveLength(3);
  });

  it("kegagalan agent tidak disimpan: permintaan berikutnya mencoba lagi", async () => {
    const panel = makePanel();
    panel.state.failures["job-get"] = "pekerjaan tidak ditemukan";
    expect((await panel.send("GET", `/api/jobs/${ID}`)).status).toBe(424);
    panel.state.failures = {};
    panel.state.answers["job-get"] = chunk(jobView());
    expect((await panel.send("GET", `/api/jobs/${ID}`)).status).toBe(200);
  });

  it("daftar pekerjaan: satu panggilan agent untuk semua tab dalam 1,5 detik", async () => {
    const panel = makePanel();
    panel.state.answers["job-list"] = [jobView()];
    const list = () => panel.send("GET", "/api/jobs", undefined, panel.signIn());
    const answers = await Promise.all([list(), list()]);
    panel.state.now += 1499;
    answers.push(await list());
    for (const answer of answers) expect(answer).toEqual({ status: 200, body: [jobView()] });
    expect(panel.ops()).toEqual(["job-list"]);
    panel.state.now += 1;
    await list();
    expect(panel.ops()).toEqual(["job-list", "job-list"]);

    panel.state.now += 2000;
    panel.state.failures["job-list"] = "agent tidak menjawab";
    expect((await list()).status).toBe(424);
    panel.state.failures = {};
    expect((await list()).status).toBe(200);
  });

  it("daftar yang disimpan dibuang saat pekerjaan dimulai, ditolak, dihentikan, atau terbaca sudah selesai", async () => {
    const panel = makePanel();
    const list = async () => (await panel.send("GET", "/api/jobs")).body;
    const now = (...jobs: unknown[]) => {
      panel.state.answers["job-list"] = jobs;
    };
    now();
    expect(await list()).toEqual([]);
    panel.state.answers["job-start"] = jobView();
    await panel.send("POST", "/api/backup/now", {});
    now(jobView());
    expect(await list()).toEqual([jobView()]);

    const stopped = jobView({ status: "stopped" });
    panel.state.answers["job-stop"] = stopped;
    await panel.send("POST", `/api/jobs/${ID}/stop`);
    now(stopped);
    expect(await list()).toEqual([stopped]);

    // Dimulai dari terminal server: penolakannya adalah tanda pertama bagi panel.
    panel.state.failures["job-start"] = "Pekerjaan lain sedang berjalan: backup-now";
    await panel.send("POST", "/api/backup/now", {});
    now(jobView());
    expect(await list()).toEqual([jobView()]);

    const done = jobView({ status: "ok" });
    panel.state.answers["job-get"] = chunk(done);
    await panel.send("GET", `/api/jobs/${ID}`);
    now(done);
    expect(await list()).toEqual([done]);

    panel.state.now += 1000;
    panel.state.failures["job-get"] = "pekerjaan tidak ditemukan";
    await panel.send("GET", `/api/jobs/${ID}`);
    now();
    expect(await list()).toEqual([]);
  });

  it("daftar yang diminta sebelum pekerjaan dimulai tidak disimpan sesudahnya", async () => {
    const panel = makePanel();
    let release = (_jobs: unknown[]) => {};
    panel.state.answers["job-list"] = () => new Promise((resolve) => (release = resolve));
    const early = panel.send("GET", "/api/jobs");
    await new Promise((resolve) => setTimeout(resolve, 5));
    panel.state.answers["job-start"] = jobView();
    await panel.send("POST", "/api/backup/now", {});
    release([]);
    await early;
    panel.state.answers["job-list"] = [jobView()];
    expect((await panel.send("GET", "/api/jobs")).body).toEqual([jobView()]);
  });

  it("id atau offset tidak sah → 400; stop meneruskan id dan tercatat", async () => {
    const panel = makePanel();
    for (const path of ["/api/jobs/x", `/api/jobs/${ID}?offset=-1`, `/api/jobs/${ID}?offset=1.5`])
      expect((await panel.send("GET", path)).status).toBe(400);
    expect((await panel.send("POST", "/api/jobs/x/stop")).status).toBe(400);
    expect(panel.state.calls).toEqual([]);
    panel.state.answers["job-stop"] = execJob();
    expect(await panel.send("POST", `/api/jobs/${ID}/stop`)).toEqual({
      status: 200,
      body: { job: execJob() },
    });
    expect(panel.state.calls).toEqual([
      { op: "job-stop", id: ID, spaces: ["main", "panel"], actor: "admin" },
    ]);
    expect(panel.audits()).toMatchObject([{ action: "job-stop", target: ID, ok: true }]);
  });
});
