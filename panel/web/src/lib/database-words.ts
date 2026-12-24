import type {
  DatabaseService,
  DatabaseVariable,
  DatabaseView,
  ManagedDatabase,
  ServiceEngine,
} from "../api";
import { envNameProblem } from "./dotenv";
import { splitDatabase } from "./env-database";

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

// ---- From a laptop ------------------------------------------------------------------------------

/** A port of the laptop that a database of its own does not use. */
export const LAPTOP_PORT = { postgres: 15432, mariadb: 13306, mysql: 13306 };

/** Opens the database at a port of the laptop for as long as the command runs. `server` null = not known here. */
export function tunnelCommand(
  { engine, host, port }: Pick<DatabaseView, "engine" | "host" | "port">,
  server: string | null,
): string {
  const target = host.includes(":") ? `[${host}]` : host;
  return `ssh -N -L ${LAPTOP_PORT[engine]}:${target}:${port} <pengguna>@${server ?? "<ip-server>"}`;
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
