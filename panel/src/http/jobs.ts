import { z } from "zod";
import {
  jobSchema,
  type PanelApp,
  type PanelContext,
  type PanelDeps,
  parseAnswer,
  type Tools,
} from "./context.js";
import { createShare } from "./share.js";

// Pekerjaan panjang di agent: daftar, potongan log, dan hentikan.

const JOB_ID_RE = /^\d{14}-[0-9a-f]{6}$/;
const BAD_JOB_ID = "ID pekerjaan tidak valid.";
/** Halaman mengambil log tiap 1 detik; beberapa tab untuk pekerjaan yang sama cukup satu panggilan agent. */
const SHARE_MS = 900;

const chunkSchema = z.looseObject({ job: jobSchema, text: z.string() });
type Chunk = z.infer<typeof chunkSchema>;

export function mountJobs(app: PanelApp, deps: PanelDeps, tools: Tools): void {
  const { act, agentCall, jobList, refuseLocked } = tools;
  const chunks = createShare<Chunk>({ keepMs: SHARE_MS, now: deps.now });

  const readChunk = async (c: PanelContext, id: string, offset: number): Promise<Chunk> => {
    let running = false;
    try {
      const chunk = await chunks.read(`${id}:${offset}`, async () =>
        parseAnswer(chunkSchema, await agentCall(c, { op: "job-get", id, offset })),
      );
      running = chunk.job.status === "running";
      return chunk;
    } finally {
      // Sudah berakhir, atau catatannya tidak ada lagi: daftar yang disimpan mungkin masih menyebutnya berjalan.
      if (!running) jobList.drop();
    }
  };

  app.get("/api/jobs", async (c) => c.json(await jobList.read(c)));

  app.get("/api/jobs/:id", async (c) => {
    const id = c.req.param("id");
    if (!JOB_ID_RE.test(id)) return c.json({ error: BAD_JOB_ID }, 400);
    const offset = Number(c.req.query("offset") ?? 0);
    if (!Number.isSafeInteger(offset) || offset < 0)
      return c.json({ error: "Nilai offset tidak valid." }, 400);
    const chunk = await readChunk(c, id, offset);
    const { type, target, status } = chunk.job;
    // Hasil perintah bisa berisi nilai variabel: hanya untuk sesi yang membuka aplikasinya, atau sesi pemulai selama
    // perintah berjalan. Diperiksa di setiap permintaan, juga saat jawaban agent dipakai bersama.
    if (type === "app-exec") {
      const starter = status === "running" && deps.store.ownsExecJob(c.get("sessionToken"), id);
      const locked = starter ? null : refuseLocked(c, target);
      if (locked) return locked;
    }
    return c.json(chunk);
  });

  app.post("/api/jobs/:id/stop", async (c) => {
    const id = c.req.param("id");
    if (!JOB_ID_RE.test(id)) return c.json({ error: BAD_JOB_ID }, 400);
    const stop = act(c, { action: "job-stop", target: id }, { op: "job-stop", id });
    const answer = await stop.finally(jobList.drop);
    return c.json({ job: parseAnswer(jobSchema, answer) });
  });
}
