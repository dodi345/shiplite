// @ts-check
// Operasi berkas di folder data app. Isi shared/<folder>/ milik user app dan bisa ditukar proses app kapan saja (mis.
// folder diganti symlink ke /etc di antara pemeriksaan dan penulisan), jadi root tidak pernah mengerjakannya sendiri:
// berkas ini dijalankan ulang sebagai USER APP, dan kernel yang menolak kalau path-nya mengarah ke luar haknya.
//
//   node lib/app-files.js <operasi> <argumen JSON>
// Keluaran: satu baris JSON { value } atau { error }. Isinya ditulis proses milik user app: jangan dipercaya.
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { must } from "./system.js";

/** Lingkungan proses anak: milik root tidak ikut, karena user app bisa membaca /proc/<pid>/environ. */
export const CHILD_ENV = { PATH: "/usr/sbin:/usr/bin:/sbin:/bin", LC_ALL: "C" };
const TIMEOUT_MS = 10 * 60_000;
const SQLITE_HEADER = Buffer.from("SQLite format 3\0", "latin1");

/** @param {string} file @returns {fs.Stats | undefined} undefined = tidak ada */
const lstat = (file) => fs.lstatSync(file, { throwIfNoEntry: false });

/** Hapus, termasuk folder hanya-baca (bukan root, jadi izin tulisnya dibuka dulu). @param {string} file */
function remove(file) {
  const unlock = (/** @type {string} */ dir) => {
    fs.chmodSync(dir, 0o700);
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) if (entry.isDirectory()) unlock(path.join(dir, entry.name));
  };
  if (lstat(file)?.isDirectory()) unlock(file);
  fs.rmSync(file, { recursive: true, force: true });
}

/** @typedef {{ dest: string, ours: boolean, moved: [string, string][] }} Touched */

export const operations = {
  /**
   * @param {{ file: string }} args
   * @returns {{ kind: "file" | "folder" | "symlink" | "other" | null, sqlite: boolean }} kind null = tidak ada
   */
  inspect({ file }) {
    const stat = lstat(file);
    if (stat === undefined) return { kind: null, sqlite: false };
    if (stat.isDirectory()) return { kind: "folder", sqlite: false };
    if (!stat.isFile()) return { kind: stat.isSymbolicLink() ? "symlink" : "other", sqlite: false };
    // O_NONBLOCK: kalau ditukar jadi FIFO, membukanya tidak menggantung.
    const fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
    try {
      const head = Buffer.alloc(SQLITE_HEADER.length);
      return { kind: "file", sqlite: fs.readSync(fd, head, 0, head.length, 0) === head.length && head.equals(SQLITE_HEADER) };
    } finally {
      fs.closeSync(fd);
    }
  },

  /**
   * Pindahkan data lama ke <dest><akhiran>.sebelum-restore-<stamp>. Gagal di tengah tetap mengembalikan yang sudah
   * dipindah. `ours`: dest tidak (lagi) berisi data lama, jadi boleh dibuang saat undo.
   * @param {{ dest: string, suffixes: string[], stamp: string }} args
   * @returns {Touched & { error: string | null }}
   */
  setAside({ dest, suffixes, stamp }) {
    /** @type {[string, string][]} */
    const moved = [];
    let ours = false;
    try {
      ours = lstat(dest) === undefined;
      for (const suffix of suffixes) {
        if (lstat(dest + suffix) === undefined) continue;
        const aside = `${dest}${suffix}.sebelum-restore-${stamp}`;
        fs.renameSync(dest + suffix, aside);
        moved.push([dest + suffix, aside]);
        if (suffix === "") ours = true;
      }
      return { dest, ours, moved, error: null };
    } catch (error) {
      return { dest, ours, moved, error: error instanceof Error ? error.message : String(error) };
    }
  },

  /** Buang hasil setengah jadi, lalu kembalikan data lama. @param {Touched} touched */
  putBack({ dest, ours, moved }) {
    if (ours) remove(dest);
    for (const [original, aside] of moved) {
      remove(original);
      fs.renameSync(aside, original);
    }
    return null;
  },

  /** @param {{ dir: string }} args */
  mkdir({ dir }) {
    fs.mkdirSync(dir, { recursive: true });
    return null;
  },

  /**
   * Buat beberapa folder sekaligus (satu proses); yang sudah ada tidak diubah.
   * @param {{ base: string, folders: string[] }} args
   * @returns {[string, string][]} yang gagal: [folder, alasan]
   */
  mkdirs({ base, folders }) {
    /** @type {[string, string][]} */
    const failed = [];
    for (const folder of folders) {
      try {
        fs.mkdirSync(path.join(base, folder), { recursive: true });
      } catch (error) {
        failed.push([folder, error instanceof Error ? error.message : String(error)]);
      }
    }
    return failed;
  },

  /** Kosongkan folder tanpa menghapus foldernya. @param {{ dir: string }} args */
  empty({ dir }) {
    for (const name of fs.readdirSync(dir)) remove(path.join(dir, name));
    return null;
  },
};

/**
 * uid dan gid user app kalau proses ini root; null = bukan root (test), dikerjakan sebagai user yang sama.
 * @param {import("./system.js").System} sys
 * @param {string} user
 */
export function appIds(sys, user) {
  if (process.getuid?.() !== 0) return null;
  const id = (/** @type {string} */ flag) => Number(must(sys.run, "id", [flag, user]).stdout.trim());
  const ids = { uid: id("-u"), gid: id("-g") };
  // Jawaban kosong menjadi 0: jangan sampai "dengan hak app" ternyata root.
  if (!(ids.uid > 0 && ids.gid > 0)) throw new Error(`user ${user}: uid atau gid tidak wajar`);
  return ids;
}

/**
 * Pelaksana dengan hak user app.
 * @param {import("./system.js").System} sys
 * @param {string} user
 */
export function asAppUser(sys, user) {
  const ids = appIds(sys, user);
  return {
    ids,
    /**
     * Jalankan perintah; stdin dan stdout boleh berkas yang sudah dibuka pemanggil.
     * @param {string} cmd
     * @param {string[]} args
     * @param {{ stdin?: number, stdout?: number }} [io]
     */
    run(cmd, args, io = {}) {
      const result = spawnSync(cmd, args, {
        ...ids,
        cwd: "/",
        env: CHILD_ENV,
        encoding: "utf8",
        timeout: TIMEOUT_MS,
        killSignal: "SIGKILL",
        maxBuffer: 16 * 1024 * 1024,
        stdio: [io.stdin ?? "ignore", io.stdout ?? "pipe", "pipe"],
      });
      return { status: result.status, stdout: result.stdout ?? "", stderr: (result.stderr || result.error?.message || "").trim() };
    },
    /**
     * @template {keyof typeof operations} K
     * @param {K} operation
     * @param {Parameters<(typeof operations)[K]>[0]} args
     * @returns {ReturnType<(typeof operations)[K]>}
     */
    call(operation, args) {
      if (ids === null) return /** @type {any} */ (operations[operation])(args);
      const result = this.run(process.execPath, [import.meta.filename, operation, JSON.stringify(args)]);
      let answer;
      try {
        answer = JSON.parse(result.stdout);
      } catch {
        throw new Error(result.stderr.slice(-300) || `operasi berkas ${operation} gagal`);
      }
      if (typeof answer?.error === "string") throw new Error(answer.error.slice(0, 500));
      return answer?.value;
    },
  };
}

/** @typedef {ReturnType<typeof asAppUser>} AppUser */

/** Dijalankan langsung (bukan diimpor). */
function isMain() {
  try {
    return fs.realpathSync(process.argv[1] ?? "") === import.meta.filename;
  } catch {
    return false;
  }
}

if (isMain()) {
  try {
    const run = /** @type {Record<string, (args: any) => unknown>} */ (operations)[process.argv[2] ?? ""];
    if (run === undefined) throw new Error("operasi tidak dikenal");
    process.stdout.write(`${JSON.stringify({ value: run(JSON.parse(process.argv[3] ?? "")) })}\n`);
  } catch (error) {
    process.stdout.write(`${JSON.stringify({ error: error instanceof Error ? error.message : String(error) })}\n`);
    process.exitCode = 1;
  }
}
