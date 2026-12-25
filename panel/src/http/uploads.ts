import { randomBytes } from "node:crypto";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readdirSync,
  rmSync,
  statfsSync,
  statSync,
} from "node:fs";
import { open, rm } from "node:fs/promises";
import path from "node:path";
import { Readable, Transform } from "node:stream";
import { pipeline } from "node:stream/promises";
import type { ReadableStream } from "node:stream/web";

// SQL files on their way to an import. The panel writes one to disk as it comes in; the engine opens it by its name
// (args.upload of the job db-import) and deletes it after the job. Whose it is stays in memory only.

/** Cloudflare lets no more through either. */
export const MAX_UPLOAD_BYTES = 100 * 1024 ** 2;
const MAX_WAITING = 2;
/** Of all users together, so that members cannot fill the disk of everybody. */
const MAX_TOTAL_BYTES = 500 * 1024 ** 2;
/** Of one space, so that it cannot take the place of all others. */
const MAX_SPACE_BYTES = 300 * 1024 ** 2;
/** Stays free: the import needs room for the data as well, and every app and database writes to this disk. */
const RESERVE_BYTES = 1024 ** 3;
/** While a file comes in, the disk is looked at again after so much. */
const LOOK_EVERY_BYTES = 4 * 1024 ** 2;
const KEEP_MS = 24 * 3_600_000;
/** A sender that is silent for this long is gone. */
const IDLE_MS = 60_000;
export const UPLOAD_RE = /^[0-9a-f]{32}$/;
/** Of a file that a job reads: it is not left over, also when the panel restarts. */
const GIVEN_MODE = 0o400;

export const TOO_LARGE =
  "Berkas lebih besar dari 100 MB. Impor berkas sebesar itu dari terminal server.";
const DISK_FULL =
  "Ruang disk server tinggal sedikit, sehingga berkas ini tidak dapat diterima. Minta pengelola server mengosongkan atau menambah ruang disk.";
const ALL_TAKEN =
  "Berkas lain yang menunggu impor sudah memakai seluruh tempat unggahan server ini (500 MB). Coba lagi nanti, atau impor dari terminal server.";
const SPACE_TAKEN =
  "Berkas yang menunggu impor di ruang ini sudah memakai batasnya (300 MB). Coba lagi nanti, atau impor dari terminal server.";
const SILENT =
  "Unggahan terhenti karena tidak ada data yang masuk selama satu menit. Periksa koneksi Anda, lalu unggah lagi.";
const CUT_SHORT = "Berkas itu tidak terkirim seluruhnya. Unggah lagi.";
export const GONE = "Berkas unggahan itu tidak ada lagi. Unggah berkasnya sekali lagi.";

export class UploadProblem extends Error {
  constructor(
    readonly status: 400 | 413 | 424 | 429,
    message: string,
  ) {
    super(message);
  }
}

type Entry = {
  user: number;
  space: string;
  database: string;
  state: "coming" | "ready" | "given";
  at: number;
  /** What the request says it is, 0 = nothing. */
  told: number;
};

const freeBytesOf = (dir: string): number => {
  const { bavail, bsize } = statfsSync(existsSync(dir) ? dir : path.dirname(dir));
  return bavail * bsize;
};

export function createUploads({
  dir,
  now,
  maxBytes = MAX_UPLOAD_BYTES,
  maxTotal = MAX_TOTAL_BYTES,
  maxSpace = MAX_SPACE_BYTES,
  idleMs = IDLE_MS,
  freeBytes = () => freeBytesOf(dir),
}: {
  dir: string;
  now: () => number;
  maxBytes?: number;
  maxTotal?: number;
  maxSpace?: number;
  idleMs?: number;
  freeBytes?: () => number;
}) {
  const entries = new Map<string, Entry>();
  const fileOf = (upload: string) => path.join(dir, upload);
  const drop = (upload: string) => {
    entries.delete(upload);
    rmSync(fileOf(upload), { force: true });
  };

  /** False = it is not there (any more). */
  const setMode = (upload: string, mode: number): boolean => {
    try {
      chmodSync(fileOf(upload), mode);
      return true;
    } catch {
      return false;
    }
  };

  /** Deletes the files for which `isOver` is true; other files in the folder are not ours. */
  const sweep = (isOver: (name: string, mode: number, age: number) => boolean) => {
    let names: string[];
    try {
      names = readdirSync(dir);
    } catch {
      return; // No upload yet.
    }
    for (const name of names.filter((name) => UPLOAD_RE.test(name))) {
      const stat = statSync(fileOf(name), { throwIfNoEntry: false });
      const since = entries.get(name)?.at ?? stat?.mtimeMs ?? 0;
      if (stat && isOver(name, stat.mode & 0o777, now() - since)) drop(name);
    }
  };
  sweep((_, mode, age) => mode !== GIVEN_MODE || age > KEEP_MS);
  const prune = () =>
    sweep((name, _, age) => age > KEEP_MS && entries.get(name)?.state !== "coming");

  const sizeOf = (name: string) => statSync(fileOf(name), { throwIfNoEntry: false })?.size ?? 0;
  /** All files here with what is still on its way, except `without`; `own` = of this space. */
  const others = (space: string, without: string | null) => {
    const names = new Set([...entries.keys(), ...(existsSync(dir) ? readdirSync(dir) : [])]);
    let total = 0;
    let own = 0;
    let coming = 0;
    for (const name of names) {
      if (name === without || !UPLOAD_RE.test(name)) continue;
      const size = sizeOf(name);
      const entry = entries.get(name);
      const rest = entry?.state === "coming" ? Math.max(0, entry.told - size) : 0;
      total += size + rest;
      if (entry?.space === space) own += size + rest;
      coming += rest;
    }
    return { total, own, coming };
  };
  /** Refuses `bytes` more on the disk; `without` = a file that makes way, or the one that is being written. */
  const requireRoom = (
    space: string,
    bytes: number,
    more: number,
    without: string | null,
    freed = 0,
  ) => {
    const { total, own, coming } = others(space, without);
    if (freeBytes() + freed - coming - more < RESERVE_BYTES)
      throw new UploadProblem(424, DISK_FULL);
    if (own + bytes > maxSpace) throw new UploadProblem(429, SPACE_TAKEN);
    if (total + bytes > maxTotal) throw new UploadProblem(429, ALL_TAKEN);
  };

  /** The oldest of this user that waits, which makes way for one more; null = there is room. */
  const inTheWay = (user: number): string | null => {
    // Deleted by the engine after a job whose start gave no answer.
    for (const [name, { state }] of entries)
      if (state === "given" && !existsSync(fileOf(name))) entries.delete(name);
    const own = [...entries].filter(([, entry]) => entry.user === user);
    if (own.length < MAX_WAITING) return null;
    const [oldest] = own
      .filter(([, { state }]) => state === "ready")
      .sort(([, a], [, b]) => a.at - b.at);
    if (oldest) return oldest[0];
    const given = own.filter(([, { state }]) => state === "given");
    if (given.length === 0)
      throw new UploadProblem(
        429,
        "Masih ada dua unggahan yang berjalan. Tunggu sampai salah satunya selesai.",
      );
    // Its job may run, or not: the start gave no answer.
    const first = Math.min(...given.map(([, { at }]) => at));
    const hours = Math.max(1, Math.ceil((first + KEEP_MS - now()) / 3_600_000));
    throw new UploadProblem(
      429,
      `Berkas yang Anda unggah sebelumnya mungkin masih dipakai untuk impor. Periksa Aktivitas › Proses. Tempatnya tersedia lagi setelah impor itu selesai, paling lambat ${hours} jam lagi.`,
    );
  };

  const write = async (
    upload: string,
    body: ReadableStream<Uint8Array>,
    { space, told }: Entry,
    gone: AbortSignal,
  ): Promise<number> => {
    let bytes = 0;
    let nextLook = LOOK_EVERY_BYTES;
    const silent = new AbortController();
    const timer = setTimeout(() => silent.abort(), idleMs);
    const count = new Transform({
      transform(chunk: Buffer, _, done) {
        timer.refresh();
        bytes += chunk.length;
        if (bytes > maxBytes) return done(new UploadProblem(413, TOO_LARGE));
        // A length that was told is counted already.
        if (told === 0 || bytes >= nextLook) {
          nextLook = bytes + LOOK_EVERY_BYTES;
          try {
            requireRoom(space, Math.max(told, bytes), chunk.length, upload);
          } catch (error) {
            return done(error as Error);
          }
        }
        done(null, chunk);
      },
    });
    const handle = await open(fileOf(upload), "wx", 0o600);
    try {
      await pipeline(Readable.fromWeb(body), count, handle.createWriteStream(), {
        signal: AbortSignal.any([silent.signal, gone]),
      });
    } catch (error) {
      if (silent.signal.aborted) throw new UploadProblem(400, SILENT);
      throw error;
    } finally {
      clearTimeout(timer);
      await handle.close().catch(() => {});
    }
    if (told !== 0 && bytes !== told) throw new UploadProblem(400, CUT_SHORT);
    return bytes;
  };

  return {
    /** Deletes what is older than 24 hours. */
    prune,

    /** `length` = what the request says, null = nothing; `gone` = the sender has left. */
    async receive(
      user: number,
      { space, database }: { space: string; database: string },
      body: ReadableStream<Uint8Array> | null,
      length: number | null,
      gone: AbortSignal,
    ): Promise<{ upload: string; bytes: number }> {
      if (length !== null && length > maxBytes) throw new UploadProblem(413, TOO_LARGE);
      if (body === null) throw new UploadProblem(400, "Berkas itu kosong.");
      prune();
      const oldest = inTheWay(user);
      requireRoom(space, length ?? 0, length ?? 0, oldest, oldest === null ? 0 : sizeOf(oldest));
      if (oldest !== null) drop(oldest);
      const upload = randomBytes(16).toString("hex");
      const entry: Entry = { user, space, database, state: "coming", at: now(), told: length ?? 0 };
      entries.set(upload, entry);
      try {
        mkdirSync(dir, { recursive: true, mode: 0o700 });
        chmodSync(dir, 0o700);
        const bytes = await write(upload, body, entry, gone);
        if (bytes === 0) throw new UploadProblem(400, "Berkas itu kosong.");
        entry.state = "ready";
        entry.at = now();
        return { upload, bytes };
      } catch (error) {
        entries.delete(upload);
        await rm(fileOf(upload), { force: true });
        if ((error as NodeJS.ErrnoException).code === "ENOSPC")
          throw new UploadProblem(424, DISK_FULL);
        throw error;
      }
    },

    /** Is this one waiting, made by this user for this database? */
    has(user: number, database: string, upload: string): boolean {
      const entry = entries.get(upload);
      return entry?.user === user && entry.database === database && entry.state === "ready";
    },

    /**
     * Hands it to the job that `start` starts. The engine deletes it, but not when it refuses that job. If an error does
     * not say that (`refused`), the job may read it: it stays until it is 24 hours old.
     */
    async give<T>(
      upload: string,
      start: () => Promise<T>,
      refused: (error: unknown) => boolean,
    ): Promise<T> {
      const entry = entries.get(upload);
      if (entry?.state !== "ready" || !setMode(upload, GIVEN_MODE))
        throw new UploadProblem(400, GONE);
      entry.state = "given";
      try {
        const answer = await start();
        entries.delete(upload);
        return answer;
      } catch (error) {
        if (refused(error)) drop(upload);
        throw error;
      }
    },
  };
}

export type Uploads = ReturnType<typeof createUploads>;
