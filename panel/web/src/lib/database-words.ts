import type {
  BackupFile,
  DatabaseService,
  DatabaseTest,
  DatabaseVariable,
  DatabaseView,
  ManagedDatabase,
  PreviousDatabase,
  ServiceEngine,
} from "../api";
import { ago, dateTime, durationBetween } from "../format";
import type { Status } from "../ui/controls";
import { commandWord, spaceOption } from "./commands";
import { envNameProblem } from "./dotenv";
import { splitDatabase } from "./env-database";
import { joinWords } from "./runtime-rules";

// Words and small rules of the Database pages, without React so that they can be tested.

/** Same text as NO_DATABASE of the server (src/http/databases.ts). */
export const isMissingDatabase = (message: string): boolean =>
  message === "Database tidak ditemukan.";

/** Where the database is; a manager does not get the address of one of another space. */
export const placeOf = (database: ManagedDatabase & Partial<Pick<DatabaseView, "host">>): string =>
  database.local ? "Server ini" : (database.host ?? "Di luar server");

export const appsOf = ({ links }: Pick<ManagedDatabase, "links">): string =>
  links.length === 0 ? "Belum dipakai" : links.map(({ app }) => app).join(", ");

export const usedBy = <T extends Pick<ManagedDatabase, "links">>(databases: T[], app: string) =>
  databases.filter(({ links }) => links.some((link) => link.app === app));

/** False = the server refused to drop it: it can only be removed again or forgotten. */
export const isUsable = ({ removalProblem }: Pick<ManagedDatabase, "removalProblem">): boolean =>
  removalProblem === undefined;

/** For managers of a shared server; null = every space could be read. */
export const unreadableSpaces = (
  ids: string[] | undefined,
  names: Map<string, string>,
): string | null =>
  ids === undefined || ids.length === 0
    ? null
    : `Database di ruang ${ids.map((id) => names.get(id) ?? id).join(", ")} tidak dapat dibaca.`;

/** Can users of other databases see the names in this service? In the MariaDB that Shiplite installs they are hidden. */
export const namesVisible = (engine: ServiceEngine, services: DatabaseService[]): boolean =>
  engine === "postgres" ||
  services.some((service) => service.engine === engine && service.state === "existing");

/** The highest limit of one database, and what a service of Shiplite allows for all of them together. */
export const MAX_CONNECTIONS = 40;
/** `services` null = not known. A service that Shiplite did not install has a number of its own. */
export function limitHint(
  { engine, port }: Pick<DatabaseView, "engine" | "port">,
  services: DatabaseService[] | null,
): string {
  const family = engine === "postgres" ? "postgres" : "mariadb";
  const ours = services?.some(
    (service) => service.engine === family && service.port === port && service.state === "ours",
  );
  return ours
    ? `Semua database di layanan ini berbagi ${MAX_CONNECTIONS} koneksi.`
    : `Paling banyak ${MAX_CONNECTIONS} untuk satu database.`;
}

const NAME = /^[A-Za-z0-9][A-Za-z0-9_-]{0,47}$/;
/** Why a new database cannot have this name; null = it can. The server knows a few more names it refuses. */
export function databaseNameProblem(name: string): string | null {
  if (name === "") return "Isi nama database.";
  return NAME.test(name)
    ? null
    : "Nama database hanya boleh berisi huruf, angka, - dan _, diawali huruf atau angka, paling panjang 48 karakter.";
}

// ---- Backups ------------------------------------------------------------------------------------

/** How long the engine keeps a database after another one took its place (KEEP_DAYS in engine/lib/db-switch.js). */
export const KEEP_DAYS = 7;

/** The state of the backups in a few words. `stored` = the space has a storage; null = not known. */
export function backupWords(
  {
    backup,
    lastBackup,
  }: Pick<ManagedDatabase, "backup"> & {
    /** A manager is not told of warnings in another space. */
    lastBackup: { ok: boolean; at: string; warnings?: string[] } | null;
  },
  stored: boolean | null,
): { status: Status; label: string; at: string | null } {
  const at = lastBackup?.at ?? null;
  // The page itself warns about that, once.
  if (stored === false) return { status: "off", label: "Belum dicadangkan", at: null };
  if (lastBackup?.ok === false) return { status: "bad", label: "Gagal", at };
  if (!backup) return { status: "off", label: "Tidak dicadangkan", at };
  if (lastBackup === null) return { status: "off", label: "Belum pernah", at };
  if (lastBackup.warnings?.length) return { status: "warn", label: "Berhasil, ada catatan", at };
  return { status: "ok", label: "Berhasil", at };
}

/** The backup made closest to `at`; null = there is none. */
export function nearestBackup<T extends Pick<BackupFile, "at">>(files: T[], at: string): T | null {
  const gap = (file: T) => Math.abs(Date.parse(file.at) - Date.parse(at));
  return files.reduce<T | null>(
    (best, file) => (best === null || gap(file) < gap(best) ? file : best),
    null,
  );
}

/** Its time, and how far that is from the backup at `at`. */
export function nearestText(file: Pick<BackupFile, "at">, at: string): string {
  const later = Date.parse(file.at) >= Date.parse(at);
  const gap = later ? durationBetween(at, file.at) : durationBetween(file.at, at);
  return `${dateTime(file.at)}, ${gap} ${later ? "sesudah" : "sebelum"} cadangan ini`;
}

type Used = Pick<DatabaseView, "origin" | "links">;
/** What the apps notice when the database behind them changes; null = no app uses it. */
const appsMove = ({ links }: Used): string | null =>
  links.length === 0
    ? null
    : `${appsOf({ links })} diarahkan ke database tersebut, lalu dimulai ulang.`;

/** What a restore does, one line each, before anything is asked. */
export function restoreEffects(database: Used, when: string): string[] {
  const made = database.origin === "created";
  const moved = appsMove(database);
  return [
    `Isi cadangan ${when} dipasang ke ${made ? "database baru" : "database kosong yang Anda sediakan"}. Perubahan setelah waktu itu tidak ada di dalamnya.`,
    ...(moved === null ? [] : [moved]),
    made
      ? `Database yang sekarang disimpan ${KEEP_DAYS} hari dan dapat dipakai kembali. Selama itu ruang disk terpakai dua kali.`
      : `Database yang sekarang tidak diubah. Alamatnya disimpan ${KEEP_DAYS} hari, jadi dapat dipakai kembali.`,
    "Jika pemulihan gagal, database yang sekarang tetap dipakai.",
  ];
}

// ---- Import -------------------------------------------------------------------------------------

/** What an import does, one line each, before anything is asked. Only for a database that Shiplite made. */
export function importEffects(database: Pick<DatabaseView, "name" | "links">): string[] {
  return [
    `Isi ${database.name} yang sekarang digantikan, tidak digabung.`,
    ...(database.links.length === 0
      ? []
      : [`${appsOf(database)} dimulai ulang agar memakai isi yang baru.`]),
    `Isi yang lama disimpan ${KEEP_DAYS} hari dan dapat dipakai kembali. Selama itu ruang disk terpakai dua kali.`,
    "Jika impor gagal, database yang sekarang tetap dipakai.",
  ];
}

/** For a file that is too large for the panel. */
export const importCommand = (id: string, space: string): string =>
  `sudo shiplite db import ${commandWord(id, "id")} <berkas>${spaceOption(space)}`;

/** Why Mulai impor cannot be used yet; null = it can. `missing` = tools that the tested source needs. */
export function importWaits({
  busy,
  way,
  file,
  passed,
  missing,
}: {
  busy: boolean;
  way: "file" | "copy";
  file: string | null;
  passed: boolean;
  missing: NewerVersion | null;
}): string | null {
  if (busy) return "Menunggu proses lain selesai.";
  if (way === "file") {
    if (file === "ready") return null;
    return file === "sending" ? "Menunggu unggahan selesai." : "Pilih berkasnya dahulu.";
  }
  if (!passed) return "Tes koneksi harus berhasil dahulu.";
  return missing === null ? null : `Alat PostgreSQL ${missing} belum terpasang di server.`;
}

/** The last line of a good import (engine/lib/db-import.js), without its first words; null = not there. */
export const importSummary = (log: string): string | null =>
  /^Impor selesai: (.+)$/m.exec(log)?.[1] ?? null;

// ---- Tools of newer versions of PostgreSQL ------------------------------------------------------

/** Versions whose programs a manager can install beside those of Ubuntu. */
export type NewerVersion = 17 | 18;
const newer = (text: string | undefined): NewerVersion | null =>
  text === "17" ? 17 : text === "18" ? 18 : null;

/** The version that a text of the engine misses the tools of; null = it is about something else. */
export const missingVersion = (text: string | null | undefined): NewerVersion | null =>
  newer(/Alat PostgreSQL (\d+) belum terpasang/.exec(text ?? "")?.[1]);

/** The version of a tested server, if its tools are not those of Ubuntu. */
export function newerVersion(result: DatabaseTest | null): NewerVersion | null {
  const server = result !== null && "steps" in result ? result.server : null;
  return server?.product === "postgres" ? newer(/^\d+/.exec(server.version)?.[0]) : null;
}

/** Where a previous database is; "" for one made here, which is always on this server. */
export const previousServer = (
  { origin }: Pick<Used, "origin">,
  { server = "" }: PreviousDatabase,
): string => (origin === "connected" ? server : "");

/** What going back to the previous database does, for its dialog. */
export function switchText(database: Used, previous: PreviousDatabase): string {
  const server = previousServer(database, previous);
  return [
    `Data yang masuk setelah penggantian tidak ada di ${previous.database}${server && ` (${server})`}.`,
    appsMove(database),
    `Database yang sekarang disimpan ${KEEP_DAYS} hari.`,
  ]
    .filter(Boolean)
    .join(" ");
}

/** How long a previous database stays, or why it is still there. */
export const previousText = ({
  until,
  keptFor,
}: Pick<PreviousDatabase, "until" | "keptFor">): string =>
  keptFor === undefined
    ? `Disimpan sampai ${dateTime(until)}`
    : keptFor.length === 0
      ? "Masa simpannya sudah berakhir. Masih dipakai aplikasi lain di server ini, sehingga belum dihapus."
      : `Masa simpannya sudah berakhir. Database ini belum dihapus karena penggunanya masih tercantum di variabel ${joinWords(keptFor)}.`;

/** Check and restore one backup from the terminal; `as` = the name of a new database, for one that was removed. */
export function restoreCommands(id: string, file: string, space: string, as?: string): string[] {
  const what = `${commandWord(id, "id")} ${commandWord(file, "berkas")}`;
  const where = spaceOption(space);
  const name = as === undefined ? "" : ` --as ${commandWord(as, "nama-baru")}`;
  return [
    `sudo shiplite db verify ${what}${where}`,
    `sudo shiplite db restore ${what}${name}${where}`,
  ];
}

/** What a new password does, for its dialog and its card. */
export const passwordText = ({ links }: Pick<Used, "links">): string =>
  links.length === 0
    ? "Kata sandi baru dibuat otomatis. Kata sandi lama tidak berlaku lagi."
    : `Kata sandi baru dibuat otomatis dan dipasang di ${appsOf({ links })}, lalu aplikasinya dimulai ulang. Kata sandi lama tidak berlaku lagi.`;

/** Those that need attention first; otherwise as they came. */
export const failedFirst = <T extends { planned: boolean; last: { ok: boolean } | null }>(
  rows: T[],
): T[] => [...rows.filter(isFailed), ...rows.filter((row) => !isFailed(row))];
export const isFailed = ({
  planned,
  last,
}: {
  planned: boolean;
  last: { ok: boolean } | null;
}): boolean => planned && last?.ok === false;

/** When a database was removed, for a list. */
export const removedText = (removedAt: string): string => `Dihapus ${ago(removedAt)}`;

// ---- From a laptop ------------------------------------------------------------------------------

/** A port of the laptop that a database of its own does not use. */
export const LAPTOP_PORT = { postgres: 15432, mariadb: 13306, mysql: 13306 };

/** Opens the database at a port of the laptop for as long as the command runs. `server` null = not known here. */
export function tunnelCommand(
  { engine, host, port }: Pick<DatabaseView, "engine" | "host" | "port">,
  server: string | null,
): string {
  const target = /^[0-9a-f:.]*:[0-9a-f:.]*$/i.test(host)
    ? `[${host}]`
    : commandWord(host, "alamat-database");
  return `ssh -N -L ${LAPTOP_PORT[engine]}:${target}:${port} <pengguna>@${commandWord(server ?? "", "ip-server")}`;
}

// ---- Variables of an app ------------------------------------------------------------------------

type Part = DatabaseVariable["part"];
export type VariableForm = "fields" | "url" | "both";
/** One name to fill in; "" = the app does not need this part. */
export type VariableRow = { id: string; part: Part; name: string };

export const PART_LABELS: Record<Part, string> = {
  connection: "Jenis database",
  host: "Alamat server",
  port: "Port",
  database: "Nama database",
  user: "Pengguna",
  password: "Kata sandi",
  url: "Alamat lengkap",
};
const USUAL: [Part, string][] = [
  ["connection", "DB_CONNECTION"],
  ["host", "DB_HOST"],
  ["port", "DB_PORT"],
  ["database", "DB_DATABASE"],
  ["user", "DB_USERNAME"],
  ["password", "DB_PASSWORD"],
  ["url", "DATABASE_URL"],
];

/** The names the app has already, by what they hold; the usual ones if it has none. */
export function variableRows(keys: string[]): { form: VariableForm; rows: VariableRow[] } {
  const found =
    splitDatabase(Object.fromEntries(keys.map((key) => [key, ""])), []).database?.variables ?? [];
  const urls = found.some(({ part }) => part === "url");
  const fields = found.some(({ part }) => part !== "url");
  const rows = USUAL.flatMap(([part, usual]): VariableRow[] => {
    const own = found.filter((variable) => variable.part === part);
    if (own.length > 0) return own.map(({ name }) => ({ id: `${part} ${name}`, part, name }));
    // Beside names of its own, a usual name would only be one more variable that nothing reads.
    return [{ id: part, part, name: (part === "url" ? urls : fields) ? "" : usual }];
  });
  return { form: urls ? (fields ? "both" : "url") : "fields", rows };
}

const inForm = (form: VariableForm) => (row: VariableRow) =>
  form === "both" || (row.part === "url") === (form === "url");
export const shownRows = (form: VariableForm, rows: VariableRow[]): VariableRow[] =>
  rows.filter(inForm(form));

/** What is sent for these rows. */
export const chosenVariables = (form: VariableForm, rows: VariableRow[]): DatabaseVariable[] =>
  shownRows(form, rows)
    .map(({ part, name }) => ({ name: name.trim(), part }))
    .filter(({ name }) => name !== "");

/** The first row to correct, by its id; `id` null = none in particular. */
export function variablesProblem(
  form: VariableForm,
  rows: VariableRow[],
  locked: Record<string, { name: string }> = {},
): { id: string | null; text: string } | null {
  const seen = new Set<string>();
  for (const { id, name: typed } of shownRows(form, rows)) {
    const name = typed.trim();
    if (name === "") continue;
    const problem = envNameProblem(name);
    if (problem !== null) return { id, text: problem };
    if (seen.has(name)) return { id, text: `${name} ditulis dua kali.` };
    const owner = Object.hasOwn(locked, name) ? locked[name] : undefined;
    if (owner) return { id, text: `${name} sudah diatur oleh database ${owner.name}.` };
    seen.add(name);
  }
  return seen.size === 0 ? { id: null, text: "Isi paling sedikit satu nama variabel." } : null;
}
