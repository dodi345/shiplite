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
import { isMadeAgain } from "./data-folders.js";
import { must } from "./system.js";

/** Lingkungan proses anak: milik root tidak ikut, karena user app bisa membaca /proc/<pid>/environ. */
export const CHILD_ENV = { PATH: "/usr/sbin:/usr/bin:/sbin:/bin", LC_ALL: "C" };
const TIMEOUT_MS = 10 * 60_000;

/**
 * What a program with the rights of an app may see: the machine as in app@.service and appCommandArgs (lib/workers.js),
 * less what a helper has no use for, plus `work`, one folder for its result. An app can put a symlink anywhere in its data, and it can look through
 * /proc/<pid>/root of every process of its own user, so a helper that sees more than the app shows the app more.
 * @typedef {{ dir: string, work?: string }} AppView dir: AppPaths.dir
 */

const ENGINE = path.dirname(import.meta.dirname);

/**
 * Makes that view in a mount namespace of its own (unshare), as root, and only then becomes the user of the app: until
 * then the app cannot open anything of this process in /proc. Not systemd-run: this takes less time per call, needs no
 * bus, and stays in the unit of the caller, with its limits.
 *   $1 uid  $2 gid  $3 folder of the app  $4 work folder or ""  $5 folder of the engine  $6 folder of node
 *   then the program and its arguments
 *
 * The program gets a new root with only what it needs. Covering the folders of the server (/srv/apps, /run/dbus) would not
 * be enough: a process of the app can keep /proc/<pid>/root open, and when the program ends the kernel takes the mounts
 * away one by one, so that what was covered can be seen again. Here nothing is below them but empty folders.
 *
 * Any step that fails ends it (set -e) before the program starts, and "ready" on descriptor 3 is the only proof that it
 * did start.
 */
const VIEW_SCRIPT = `set -eu
uid=$1 gid=$2 app=$3 work=$4 engine=$5 node=$6
shift 6
mask=$(umask)
umask 022
# /sys only serves as the place to make it: every server has it, and nothing below comes from there.
new=/sys
mount -t tmpfs -o mode=0755,nosuid,size=1m tmpfs $new
mkdir -p "$new/usr" "$new/etc" "$new/dev" "$new/proc" "$new/old" "$new$app" "$new$work" "$new$engine" "$new$node"
bind() { mount --no-canonicalize --rbind "$1" "$new$1"; }
bind /usr
bind /etc
for dir in /bin /sbin /lib /lib32 /lib64; do
  if [ -L "$dir" ]; then ln -s "$(readlink "$dir")" "$new$dir"; elif [ -d "$dir" ]; then mkdir "$new$dir"; bind "$dir"; fi
done
for dir in "$engine" "$node"; do
  case $dir/ in /usr/*) ;; *) bind "$dir" ;; esac
done
bind "$app"
if [ -n "$work" ]; then bind "$work"; fi
for device in null random urandom; do
  : > "$new/dev/$device"
  bind "/dev/$device"
done
mount -t proc -o nosuid,nodev,noexec,hidepid=invisible proc $new/proc
cd $new
pivot_root . old
cd /
umount -l /old
rmdir /old
# Name the source ("tmpfs", the fs from pivot_root): with a device given, mount never merges options from /etc/fstab,
# which on a real VM names the root by LABEL=/UUID= and would be looked up and fail. Every other mount here already
# gives its source, so none reads fstab.
mount -o remount,ro,nosuid tmpfs /
umask "$mask"
echo ready >&3
exec 3>&-
exec setpriv --reuid="$uid" --regid="$gid" --clear-groups --no-new-privs -- "$@"
`;
const SQLITE_HEADER = Buffer.from("SQLite format 3\0", "latin1");
/** The names that databases of SQLite have. Whether a file is one, its first bytes say. */
const DATABASE_NAME_RE = /\.(?:sqlite3?|db3?)$/i;

/** @param {string | Buffer} file a regular file @throws {Error} it cannot be opened */
export function isSqlite(file) {
  // O_NONBLOCK: kalau ditukar jadi FIFO, membukanya tidak menggantung.
  const fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
  try {
    const head = Buffer.alloc(SQLITE_HEADER.length);
    return fs.readSync(fd, head, 0, head.length, 0) === head.length && head.equals(SQLITE_HEADER);
  } finally {
    fs.closeSync(fd);
  }
}

/** @param {string} file @returns {fs.Stats | undefined} undefined = tidak ada */
const lstat = (file) => fs.lstatSync(file, { throwIfNoEntry: false });

/** The entries of a folder, as far as it can be read; their names are buffers. @param {Buffer} dir */
function* entriesOf(dir) {
  let folder;
  try {
    folder = fs.opendirSync(dir, { encoding: /** @type {any} */ ("buffer") });
    for (let entry = folder.readSync(); entry !== null; entry = folder.readSync()) yield entry;
  } catch {
    // tar cannot read it either, and says so.
  } finally {
    folder?.closeSync();
  }
}

/** Hapus, termasuk folder hanya-baca (bukan root, jadi izin tulisnya dibuka dulu). @param {string} file */
function remove(file) {
  const unlock = (/** @type {string} */ dir) => {
    fs.chmodSync(dir, 0o700);
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) if (entry.isDirectory()) unlock(path.join(dir, entry.name));
  };
  if (lstat(file)?.isDirectory()) unlock(file);
  fs.rmSync(file, { recursive: true, force: true });
}

/**
 * How many folders below `base` lead to the first symlink above `rel` that points out of `base`; 0 = every folder above
 * `rel` is either a real folder or a symlink that stays inside `base`. A symlink that stays inside is backed up as in 0.5
 * (the view is what keeps other apps out); one that leaves is refused, only so the message is clear. Run as the app's
 * user inside its view, where `base` and everything under it are the app's own.
 * @param {string} base @param {string} rel
 */
function linkAbove(base, rel) {
  const above = rel.split("/").slice(0, -1);
  for (let depth = 1; depth <= above.length; depth += 1) {
    const here = path.join(base, ...above.slice(0, depth));
    const stat = lstat(here);
    if (stat === undefined) break; // nothing is below it to read, so nothing of another app can be either
    if (!stat.isSymbolicLink()) continue;
    let real;
    try {
      real = fs.realpathSync(here);
    } catch {
      return depth; // broken or looping: it reaches nothing, and may not stay inside
    }
    if (real !== base && !real.startsWith(base + path.sep)) return depth;
  }
  return 0;
}

/** @typedef {{ dest: string, ours: boolean, moved: [string, string][] }} Touched */

/** How many names of databases beside the listed parts are given; of the others only their number. */
export const MAX_NAMED = 3;

/**
 * What a backup is about to copy, and the databases in the shared folders. Paths from shared/.
 * @typedef {object} Survey
 * @property {number[]} bytes disk space of each part
 * @property {number} largestDatabase bytes, without its -wal: that file keeps its largest size, however little is in use
 * @property {string[]} databases in the parts, those nearest to the top first
 * @property {number} moreDatabases
 * @property {string[]} beside databases in no part and in no folder for caches, logs or logins
 * @property {number} moreBeside
 * @property {boolean} stopped there was no time to look at everything
 */

export const operations = {
  /**
   * @param {{ file: string, base?: string }} args base: a folder above the file; a symlink between the two is reported
   * @returns {{ kind: "file" | "folder" | "symlink" | "other" | null, sqlite: boolean, linkAbove?: number }} kind null = tidak ada
   */
  inspect({ file, base }) {
    const depth = base === undefined ? 0 : linkAbove(base, path.relative(base, file));
    if (depth > 0) return { kind: null, sqlite: false, linkAbove: depth };
    const stat = lstat(file);
    if (stat === undefined) return { kind: null, sqlite: false };
    if (stat.isDirectory()) return { kind: "folder", sqlite: false };
    if (!stat.isFile()) return { kind: stat.isSymbolicLink() ? "symlink" : "other", sqlite: false };
    return { kind: "file", sqlite: isSqlite(file) };
  },

  /**
   * Links are never followed. Not readable = tar cannot read it either, and says so.
   * @param {{ base: string, parts: string[], folders: string[], maxDatabases: number, ms: number }} args parts: listed
   *   for the backup, none inside another; folders: all shared ones
   * @returns {Survey}
   */
  survey({ base, parts, folders, maxDatabases, ms }) {
    const end = performance.now() + ms;
    /** @type {Survey} */
    const survey = { bytes: [], largestDatabase: 0, databases: [], moreDatabases: 0, beside: [], moreBeside: 0, stopped: false };
    const root = Buffer.from(`${base}/`);
    const at = (/** @type {Buffer} */ rel) => Buffer.concat([root, rel]);
    /** On the disk; a file with holes gets its full size in the copy. @param {Buffer} file */
    const sizeOf = (file) => {
      const stat = fs.lstatSync(file, { throwIfNoEntry: false });
      return stat === undefined ? 0 : Math.max(stat.size, stat.blocks * 512);
    };
    const isDatabase = (/** @type {Buffer} */ file) => {
      try {
        return isSqlite(file);
      } catch {
        return false;
      }
    };

    /**
     * The folders nearest to the top first. A folder can have a million files or folders, and the nightly backup may use
     * 300 MB of memory: so one entry at a time, and of the folders still to come only the names, as latin1 (smaller than
     * a Buffer for each).
     * @param {string} top @param {(rel: Buffer) => boolean} skips @param {(rel: Buffer, isFile: boolean) => void} each
     */
    const visit = (top, skips, each) => {
      for (let level = [Buffer.from(top).toString("latin1")], next = []; level.length > 0; level = next, next = []) {
        for (const folder of level) {
          const dir = Buffer.from(`${folder}/`, "latin1");
          for (const entry of entriesOf(at(dir))) {
            survey.stopped ||= performance.now() > end;
            if (survey.stopped) return;
            // With encoding "buffer" the name is one, whatever the types say.
            const name = /** @type {Buffer} */ (/** @type {unknown} */ (entry.name));
            const rel = Buffer.concat([dir, name]);
            if (skips(rel)) continue;
            if (entry.isDirectory()) next.push(rel.toString("latin1"));
            else each(rel, entry.isFile() && DATABASE_NAME_RE.test(name.toString("latin1")));
          }
        }
      }
    };

    for (const part of parts) {
      const file = Buffer.from(path.join(base, part));
      const stat = fs.lstatSync(file, { throwIfNoEntry: false });
      let bytes = 0;
      if (stat?.isDirectory()) {
        visit(part, () => false, (rel, isNamed) => {
          bytes += sizeOf(at(rel));
          if (!isNamed || !isDatabase(at(rel))) return;
          survey.largestDatabase = Math.max(survey.largestDatabase, sizeOf(at(rel)));
          if (survey.databases.length < maxDatabases) survey.databases.push(rel.toString());
          else survey.moreDatabases += 1;
        });
      } else if (stat?.isFile()) {
        bytes = sizeOf(file);
        if (isDatabase(file)) survey.largestDatabase = Math.max(survey.largestDatabase, bytes);
      }
      survey.bytes.push(bytes);
    }
    for (const folder of folders) {
      // .sebelum-restore-: what setAside made, an old copy.
      const skips = (/** @type {string} */ rel) => parts.includes(rel) || isMadeAgain(rel) || rel.includes(".sebelum-restore-");
      if (skips(folder) || parts.some((part) => folder.startsWith(`${part}/`)) || !lstat(path.join(base, folder))?.isDirectory()) continue;
      visit(folder, (rel) => skips(rel.toString()), (rel, isNamed) => {
        if (!isNamed || !isDatabase(at(rel))) return;
        if (survey.beside.length < MAX_NAMED) survey.beside.push(rel.toString());
        else survey.moreBeside += 1;
      });
    }
    return survey;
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

  /** @param {{ base: string, rels: string[] }} args @returns {number[]} linkAbove of each path */
  linksAbove({ base, rels }) {
    return rels.map((rel) => linkAbove(base, rel));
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
 * Pelaksana dengan hak user app, and as root also with the view of the app (AppView).
 * @param {import("./system.js").System} sys
 * @param {AppView & { user: string }} app AppPaths, with `work` when the program needs a file there
 */
export function asAppUser(sys, { user, dir, work = "" }) {
  const ids = appIds(sys, user);
  return {
    ids,
    /**
     * Jalankan perintah; stdin dan stdout boleh berkas yang sudah dibuka pemanggil.
     * @param {string} cmd
     * @param {string[]} args
     * @param {{ stdin?: number, stdout?: number, timeoutMs?: number }} [io]
     * @throws {Error} the view of the app could not be made; nothing was run then
     */
    run(cmd, args, io = {}) {
      const [file, argv] =
        ids === null
          ? [cmd, args]
          : ["unshare", ["--mount", "--propagation=private", "--", "/bin/sh", "-c", VIEW_SCRIPT, "sh", String(ids.uid), String(ids.gid), dir, work, ENGINE, path.dirname(process.execPath), cmd, ...args]];
      const result = spawnSync(file, argv, {
        cwd: "/",
        env: CHILD_ENV,
        encoding: "utf8",
        timeout: Math.min(TIMEOUT_MS, Math.ceil(io.timeoutMs ?? TIMEOUT_MS)),
        killSignal: "SIGKILL",
        maxBuffer: 16 * 1024 * 1024,
        stdio: [io.stdin ?? "ignore", io.stdout ?? "pipe", "pipe", ...(ids === null ? [] : [/** @type {const} */ ("pipe")])],
      });
      if (ids !== null && result.output?.[3] !== "ready\n") {
        const why = (result.stderr || result.error?.message || `kode ${result.status}`).trim().slice(-300);
        throw new Error(`berkas aplikasi tidak dibuka, karena prosesnya tidak dapat dipisahkan dari aplikasi lain: ${why}`);
      }
      const isLate = /** @type {NodeJS.ErrnoException | undefined} */ (result.error)?.code === "ETIMEDOUT";
      return { status: result.status, stdout: result.stdout ?? "", stderr: (result.stderr || result.error?.message || "").trim(), isLate };
    },
    /**
     * @template {keyof typeof operations} K
     * @param {K} operation
     * @param {Parameters<(typeof operations)[K]>[0]} args
     * @returns {ReturnType<(typeof operations)[K]>}
     */
    call(operation, args) {
      if (ids === null) return /** @type {any} */ (operations[operation])(args);
      // Inside the view node does not see that the nightly backup may use 300 MB, and would clean up too late.
      const limit = operation === "survey" ? ["--max-old-space-size=96"] : [];
      const result = this.run(process.execPath, [...limit, import.meta.filename, operation, JSON.stringify(args)]);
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
