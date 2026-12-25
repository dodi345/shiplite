import type {
  DatabaseService,
  DatabaseVariable,
  DatabaseView,
  Inspection,
  ServiceEngine,
} from "../../api";
import { envNameProblem } from "../../lib/dotenv";
import {
  type PastedConnection,
  type PastedDatabase,
  pastedDatabases,
  splitDatabase,
} from "../../lib/env-database";
import { proposedDatabase } from "../../lib/inspection";

// The database of a new app: what is proposed, and what a pasted .env means for it.

export type DatabaseChoice = "none" | "create" | "existing";
export type Values = Record<string, string>;

/**
 * What the steps of one new app hand each other. It may hold secrets, so it lives in the state of the page only: never in
 * the draft, the address, or the storage of the browser.
 */
export type SetupMemory = {
  /** Ordinary variables that are not saved yet. */
  values: Values;
  /** Lines of the database, taken out of a pasted .env. */
  lines: Values;
  /** Names the user made ordinary variables again. */
  plain: string[];
  /** Of `lines`: they are of a database that is linked already, which does not fill them. */
  same: string[];
  /** Goes up with every paste that had lines of a database. */
  round: number;
  /** null = as proposed. */
  choice: DatabaseChoice | null;
  /** A database is being created or connected, also if its step is no longer shown. */
  working: boolean;
};
export const EMPTY_MEMORY: SetupMemory = {
  values: {},
  lines: {},
  plain: [],
  same: [],
  round: 0,
  choice: null,
  working: false,
};
export type Remember = (change: (old: SetupMemory) => SetupMemory) => void;

const without = (values: Values, names: string[]): Values =>
  Object.fromEntries(Object.entries(values).filter(([name]) => !names.includes(name)));

/**
 * A pasted .env: lines of the database go to their own place, `rest` is what remains. `owned` = filled by a database
 * already; the server would refuse the whole paste for one of them.
 */
export function takeOut(
  memory: SetupMemory,
  pasted: Values,
  known: DatabaseVariable[],
  owned: Values = {},
): { memory: SetupMemory; rest: Values } {
  const rest = without(splitDatabase(pasted, known).rest, Object.keys(owned));
  const lines = without(pasted, Object.keys(rest));
  const names = Object.keys(lines);
  if (names.length === 0) return { memory, rest };
  return {
    rest,
    memory: {
      ...memory,
      lines,
      same: [],
      values: without(memory.values, names),
      plain: memory.plain.filter((name) => !names.includes(name)),
      round: memory.round + 1,
    },
  };
}

/** "Jadikan variabel biasa". */
export function putBack(memory: SetupMemory, name: string): SetupMemory {
  const value = memory.lines[name];
  if (value === undefined) return memory;
  return {
    ...memory,
    lines: without(memory.lines, [name]),
    values: { ...memory.values, [name]: value },
    plain: [...memory.plain, name],
  };
}

/** These names are filled by a database now; the lines of `same` are of it too. */
export const covered = (
  memory: SetupMemory,
  names: string[],
  same: string[] = [],
): SetupMemory => ({
  ...memory,
  same: [...memory.same, ...same],
  lines: without(memory.lines, names),
  values: without(memory.values, names),
});

/** The lines that can still be of another database. */
export const waitingLines = ({ lines, same }: SetupMemory): Values => without(lines, same);

/** What is sent for `values`. An empty one never wipes what is saved already, and a database keeps its own. */
export function toSave(values: Values, saved: string[], owned: Values): Values {
  return Object.fromEntries(
    Object.entries(values).filter(
      ([name, value]) => !Object.hasOwn(owned, name) && (value !== "" || !saved.includes(name)),
    ),
  );
}

/** Variables of the app that a database fills: { DB_HOST: "toko" }. */
export const ownedVariables = (linked: DatabaseView[], app: string): Values =>
  Object.fromEntries(
    linked.flatMap(({ name, links }) =>
      links
        .filter((link) => link.app === app)
        .flatMap(({ variables }) => variables.map((variable) => [variable.name, name])),
    ),
  );

// ---- Lines of a paste ---------------------------------------------------------------------------

/** One database that the lines describe. More than one = the user chooses which is meant. */
export type Source = {
  names: string[];
  /** Other lines that agree with these. */
  alike: string[];
  lines: Values;
  database: PastedDatabase;
};

export function sourcesOf(pasted: Values, known: DatabaseVariable[], owned: Values = {}): Source[] {
  const lines = without(pasted, Object.keys(owned));
  const pick = (names: string[]): Values =>
    Object.fromEntries(names.map((name) => [name, lines[name] ?? ""]));
  return pastedDatabases(lines, known).flatMap(({ names, alike }) => {
    const { database } = splitDatabase(pick([...names, ...alike]), known);
    if (database === null) return [];
    const variables = database.variables.filter(({ name }) => names.includes(name));
    return [{ names, alike, lines: pick(names), database: { ...database, variables } }];
  });
}

const hasAddress = ({ database }: Source) => database.variables.some(({ part }) => part === "url");
/** The usual port of a pooler in front of PostgreSQL, as Supabase and others have it. */
const POOLER_PORT = 6543;
/** Only one of the two, or both ports of one pooler: otherwise nothing tells it from two servers. */
const showsPooler = (a: PastedConnection, b: PastedConnection): boolean => {
  const both = [a, b];
  const oneOf = (is: (connection: PastedConnection) => boolean) => both.filter(is).length === 1;
  const isNamed = ({ host = "" }: PastedConnection) => /pooler/i.test(host);
  const ports = both.map(({ port = 5432 }) => port).sort((one, other) => one - other);
  return (
    (a.host === b.host && oneOf(({ port }) => port === POOLER_PORT)) ||
    oneOf(isNamed) ||
    (both.every(isNamed) && ports.join() === `5432,${POOLER_PORT}`) ||
    oneOf(({ options = "" }) => new URLSearchParams(options).get("pgbouncer") === "true")
  );
};
/** Two ways to the same database. The same login alone proves nothing: many servers have postgres/postgres. */
const isPooled = (a: Source, b: Source): boolean => {
  const [one, other] = [a.database.connection, b.database.connection];
  return (
    hasAddress(a) &&
    hasAddress(b) &&
    a.database.engine === b.database.engine &&
    one.database !== undefined &&
    one.database === other.database &&
    one.user !== undefined &&
    one.user === other.user &&
    (one.password ?? other.password) === (other.password ?? one.password) &&
    showsPooler(one, other)
  );
};

/** For a new database: there is no pooler in front of it, so both addresses of such a pair become its own. */
export function sourcesForCreate(sources: Source[]): Source[] {
  const merged: Source[] = [];
  for (const source of sources) {
    const at = merged.findIndex((one) => isPooled(one, source));
    const one = merged[at];
    if (one === undefined) {
      merged.push(source);
      continue;
    }
    const variables = [...one.database.variables, ...source.database.variables];
    merged[at] = {
      names: [...one.names, ...source.names],
      alike: [...one.alike, ...source.alike],
      lines: { ...one.lines, ...source.lines },
      database: { ...one.database, variables },
    };
  }
  return merged;
}

/** Said when `filled` has names that were of two databases in the paste (`described`); null = there is nothing to say. */
export function mergedText(
  described: Source[],
  source: Source | undefined,
  filled: string[],
): string | null {
  const names = (source?.names ?? []).filter((name) => filled.includes(name));
  const parts = described.filter((one) => one.names.some((name) => names.includes(name)));
  if (parts.length < 2) return null;
  return `${names.slice(0, -1).join(", ")} dan ${names.at(-1)} diisi dengan database yang sama.`;
}

/** Names that the lines give to another database than the chosen one. */
const namesElsewhere = (sources: Source[], source: Source | undefined): string[] =>
  sources
    .filter((one) => one.names.join() !== source?.names.join())
    .flatMap(({ names, alike }) => [...names, ...alike]);

/** The lines that the database being added does not fill: `other` are of another one, `same` agree with its own. */
export function leftLines(
  lines: string[],
  sources: Source[],
  source: Source | undefined,
  filled: string[],
  owned: Values,
): { other: string[]; same: string[]; unused: string[] } {
  const left = lines.filter((name) => !filled.includes(name) && !Object.hasOwn(owned, name));
  const others = namesElsewhere(sources, source);
  const alike = source?.alike ?? [];
  return {
    other: left.filter((name) => others.includes(name)),
    same: left.filter((name) => alike.includes(name)),
    unused: left.filter((name) => !others.includes(name) && !alike.includes(name)),
  };
}

/** The usual choice for these lines. */
export const suggestedChoice = ({ database }: Source): DatabaseChoice =>
  database.local ? "create" : "existing";

/**
 * The fields of a connection. `url` is set if only the address says everything: there are no separate parts, or it has
 * additions such as ?schema=public.
 */
export function connectionOf({
  lines,
  database,
}: Source): PastedConnection & { engine?: "postgres" | "mysql"; url: string | null } {
  const { engine, connection, variables } = database;
  const { options, ...fields } = connection;
  const filled = variables.filter(({ name }) => lines[name] !== "");
  const address = filled.find(({ part, scheme }) => part === "url" && scheme !== undefined);
  const alone = filled.every(({ part }) => part === "url");
  return {
    ...fields,
    ...(engine === null ? {} : { engine }),
    url: address && (alone || options) ? (lines[address.name] ?? "").trim() : null,
  };
}

// ---- Proposal -----------------------------------------------------------------------------------

export function proposedChoice(database: Inspection["database"]): DatabaseChoice {
  return database && (database.engine !== null || database.variables.length > 0)
    ? "create"
    : "none";
}

/** Where the proposal comes from, in one sentence; null = nothing was recognised. */
export function evidenceText(database: Inspection["database"]): string | null {
  if (!database?.evidence) return null;
  const { engine, evidence } = database;
  if (engine === null) return `Terdeteksi ${evidence}.`;
  return `Terdeteksi ${engine === "postgres" ? "PostgreSQL" : "MySQL"} dari ${evidence}.`;
}

export function proposedEngine(
  source: Source | undefined,
  database: Inspection["database"],
  services: DatabaseService[],
): ServiceEngine {
  const pasted = source?.database.engine;
  if (pasted) return pasted === "postgres" ? "postgres" : "mariadb";
  return (
    proposedDatabase({ database })?.engine ??
    services.find(({ running }) => running)?.engine ??
    "postgres"
  );
}

export type VariableForm = "parts" | "url";
/** The two usual forms. `second` = the usual names belong to another database of this app. */
export function usualVariables(form: VariableForm, second = false): DatabaseVariable[] {
  if (form === "url") return [{ name: second ? "DATABASE2_URL" : "DATABASE_URL", part: "url" }];
  const parts = [
    ["CONNECTION", "connection"],
    ["HOST", "host"],
    ["PORT", "port"],
    ["DATABASE", "database"],
    ["USERNAME", "user"],
    ["PASSWORD", "password"],
  ] as const;
  return parts.map(([name, part]) => ({ name: `${second ? "DB2" : "DB"}_${name}`, part }));
}

/**
 * The names to fill: those of the chosen lines, and those of the repository unless a line gives them to another database.
 * Empty = nothing is known, or the user has to choose lines first.
 */
export function proposedVariables(
  known: DatabaseVariable[],
  { plain }: Pick<SetupMemory, "plain">,
  sources: Source[],
  source: Source | undefined,
  owned: Values,
): DatabaseVariable[] {
  if (sources.length > 0 && source === undefined) return [];
  const elsewhere = namesElsewhere(sources, source);
  // For the same name the paste counts: its scheme names the driver that the app really uses.
  const variables = new Map(known.map((variable) => [variable.name, variable]));
  for (const variable of source?.database.variables ?? [])
    variables.set(variable.name, { ...variables.get(variable.name), ...variable });
  return [...variables.values()].filter(
    ({ name }) => !elsewhere.includes(name) && !plain.includes(name) && !Object.hasOwn(owned, name),
  );
}

/** What is wrong with the names, blank ones left out; null = they can be used. */
export function variablesProblem(variables: DatabaseVariable[], owned: Values): string | null {
  if (variables.length === 0) return "Isi paling sedikit satu nama variabel.";
  const seen = new Set<string>();
  for (const { name } of variables) {
    const problem = envNameProblem(name);
    if (problem !== null) return problem;
    if (seen.has(name)) return `Nama ${name} dipakai dua kali.`;
    if (Object.hasOwn(owned, name)) return `${name} sudah diatur oleh database ${owned[name]}.`;
    seen.add(name);
  }
  return null;
}

/** Names that the example of the repository does not have. Without an example there is nothing to compare with. */
export function unlistedNames(
  variables: DatabaseVariable[],
  listed: Inspection["envNames"],
): string[] {
  if (listed.length === 0) return [];
  return variables
    .map(({ name }) => name)
    .filter((name) => !listed.some((variable) => variable.name === name));
}

/** A name for the list of databases that is not used in it yet. */
export function freeName(wanted: string, databases: DatabaseView[]): string {
  const base = wanted.trim().slice(0, 44) || "database";
  const taken = (name: string) => databases.some((database) => database.name === name);
  let name = base;
  for (let i = 2; taken(name); i += 1) name = `${base}_${i}`;
  return name;
}

/** For questions that can be answered out of order: false = a later question was answered already. */
export function newestFirst(): () => () => boolean {
  let asked = 0;
  let answered = 0;
  return () => {
    asked += 1;
    const mine = asked;
    return () => {
      if (mine < answered) return false;
      answered = mine;
      return true;
    };
  };
}

/** `real` is the name that the server would use now. true = it is neither the typed one nor the one the user was shown. */
export const nameTaken = (typed: string, shown: string | null, real: string): boolean =>
  real !== typed && real !== shown;
