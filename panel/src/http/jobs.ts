import { z } from "zod";
import { AgentError } from "../agent.js";
import { PANEL_SPACE } from "../store.js";
import {
  isNotFound,
  jobSchema,
  NO_JOB,
  type PanelApp,
  type PanelContext,
  type PanelDeps,
  parseAnswer,
  Refused,
  type Tools,
} from "./context.js";
import { route } from "./scopes.js";
import { createShare } from "./share.js";

// Pekerjaan panjang di agent: daftar, potongan log, dan hentikan.

const JOB_ID_RE = /^\d{14}-[0-9a-f]{6}$/;
const BAD_JOB_ID = "ID pekerjaan tidak valid.";
/** Halaman mengambil log tiap 1 detik; beberapa tab untuk pekerjaan yang sama cukup satu panggilan agent. */
const SHARE_MS = 900;

/** Answer of `job-get`. */
export const chunkSchema = z.looseObject({ job: jobSchema, text: z.string() });
type Chunk = z.infer<typeof chunkSchema>;

export function mountJobs(app: PanelApp, deps: PanelDeps, tools: Tools): void {
  const { agentCall, jobList, reach, record, refuseLocked, seesJob } = tools;
  const chunks = createShare<Chunk>({ keepMs: SHARE_MS, now: deps.now });

  const readChunk = async (
    c: PanelContext,
    id: string,
    offset: number,
    spaces: string[] | "*",
  ): Promise<Chunk> => {
    let running = false;
    try {
      const chunk = await chunks.read(JSON.stringify([spaces, id, offset]), async () =>
        parseAnswer(chunkSchema, await agentCall(c, { op: "job-get", id, offset }, spaces)),
      );
      running = chunk.job.status === "running";
      return chunk;
    } finally {
      // Sudah berakhir, atau catatannya tidak ada lagi: daftar yang disimpan mungkin masih menyebutnya berjalan.
      if (!running) jobList.drop();
    }
  };

  /**
   * One attempt with the spaces of the user, and for managers a second one as the server: a job of the server is in no
   * space, and a manager may follow the freezing of a space they are not in.
   */
  const readJob = async (c: PanelContext, id: string, offset: number): Promise<Chunk> => {
    const own = reach(c);
    if (own.length === 0) return readServerJob(c, id, offset);
    try {
      const chunk = await readChunk(c, id, offset, own);
      if (seesJob(c, chunk.job, own)) return chunk;
    } catch (error) {
      if (!isNotFound(error)) throw error;
    }
    return readServerJob(c, id, offset);
  };
  const readServerJob = async (c: PanelContext, id: string, offset: number): Promise<Chunk> => {
    if (!tools.isManager(c)) throw new Refused(404, NO_JOB);
    const chunk = await readChunk(c, id, offset, "*").catch((error) => {
      throw isNotFound(error) ? new Refused(404, NO_JOB) : error;
    });
    if (chunk.job.space !== null || !tools.isManager(c)) throw new Refused(404, NO_JOB);
    return chunk;
  };

  route(app, "space", "GET", "/api/jobs", async (c) => c.json(await jobList.read(c)));

  route(app, "app", "GET", "/api/jobs/:id", async (c) => {
    const id = c.req.param("id") ?? "";
    if (!JOB_ID_RE.test(id)) return c.json({ error: BAD_JOB_ID }, 400);
    const offset = Number(c.req.query("offset") ?? 0);
    if (!Number.isSafeInteger(offset) || offset < 0)
      return c.json({ error: "Nilai offset tidak valid." }, 400);
    const chunk = await readJob(c, id, offset);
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

  route(app, "app", "POST", "/api/jobs/:id/stop", async (c) => {
    const id = c.req.param("id") ?? "";
    if (!JOB_ID_RE.test(id)) return c.json({ error: BAD_JOB_ID }, 400);
    const request = { op: "job-stop", id };
    const stopServerJob = async () => {
      await readServerJob(c, id, 0);
      return agentCall(c, request, "*");
    };
    const stop = async () => {
      if (reach(c).length === 0) return stopServerJob();
      return agentCall(c, request).catch((error) => {
        if (!isNotFound(error)) throw error;
        return stopServerJob();
      });
    };
    /** So that a refusal is in the activity of the space of the job; not known = for managers only. */
    const noteSpace = async (error: unknown) => {
      if (error instanceof AgentError) {
        const chunk = await readJob(c, id, 0).catch(() => null);
        c.set("auditSpace", jobSpace(chunk?.job));
      }
      throw error;
    };
    /** Whose activity it is; a move counts for the space that has the app, a job of the server or the panel for neither. */
    const jobSpace = (answer: unknown): string | null => {
      const job = jobSchema.safeParse(answer).data;
      const space =
        job?.type === "app-move" && job.target !== null
          ? deps.store.ownerOf(job.target)
          : (job?.space ?? null);
      return space === PANEL_SPACE ? null : space;
    };
    const entry = { action: "job-stop", target: id, spaceOf: jobSpace };
    const answer = await record(c, entry, () => stop().catch(noteSpace)).finally(jobList.drop);
    return c.json({ job: parseAnswer(jobSchema, answer) });
  });
}
