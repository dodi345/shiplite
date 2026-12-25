import { beforeEach, describe, expect, it, vi } from "vitest";
import type { DatabaseVariable, DatabaseView, Inspection } from "../../web/src/api";
import { usedBy } from "../../web/src/lib/database-words";
import {
  connectionOf,
  covered,
  EMPTY_MEMORY,
  evidenceText,
  freeName,
  leftLines,
  mergedText,
  nameTaken,
  newestFirst,
  ownedVariables,
  proposedChoice,
  proposedEngine,
  proposedVariables,
  putBack,
  type SetupMemory,
  sourcesForCreate,
  sourcesOf,
  suggestedChoice,
  takeOut,
  toSave,
  unlistedNames,
  usualVariables,
  variablesProblem,
  waitingLines,
} from "../../web/src/pages/new-app/database-setup";
import { readDraft, resumeStep, stepOf } from "../../web/src/pages/new-app/draft";

const SECRET = "fake-password";
const LARAVEL = {
  APP_NAME: "Toko",
  DB_CONNECTION: "mysql",
  DB_HOST: "127.0.0.1",
  DB_PORT: "3306",
  DB_DATABASE: "toko_lama",
  DB_USERNAME: "root",
  DB_PASSWORD: SECRET,
  MAIL_HOST: "smtp.example.test",
};
const DB_NAMES = Object.keys(LARAVEL).filter((name) => name.startsWith("DB_"));
const known: DatabaseVariable[] = usualVariables("parts");
const view = (id: string, name: string, app: string | null, names: string[] = []) =>
  ({
    id,
    name,
    links: app === null ? [] : [{ app, variables: names.map((name) => ({ name, part: "url" })) }],
  }) as unknown as DatabaseView;
/** The names that are filled in, with the lines of `chosen` in use, or the only ones. */
const proposal = (
  known: DatabaseVariable[],
  memory: SetupMemory,
  chosen?: string,
  owned: Record<string, string> = {},
) => {
  const sources = sourcesOf(memory.lines, known, owned);
  const source = chosen ? sources.find(({ names }) => names.includes(chosen)) : sources[0];
  return proposedVariables(known, memory, sources, source, owned).map(({ name }) => name);
};
const repository = (database: Partial<NonNullable<Inspection["database"]>>) => ({
  engine: null,
  name: null,
  variables: [],
  evidence: null,
  ...database,
});

describe("a pasted .env", () => {
  it("gives the lines of the database their own place and leaves all others", () => {
    const { memory, rest } = takeOut(EMPTY_MEMORY, LARAVEL, []);
    expect(rest).toEqual({ APP_NAME: "Toko", MAIL_HOST: "smtp.example.test" });
    expect(Object.keys(memory.lines)).toEqual(DB_NAMES);
    expect(memory.round).toBe(1);
  });

  it("without lines of a database changes nothing", () => {
    const { memory, rest } = takeOut(EMPTY_MEMORY, { APP_NAME: "Toko" }, known);
    expect(memory).toBe(EMPTY_MEMORY);
    expect(rest).toEqual({ APP_NAME: "Toko" });
  });

  it("a line can be made an ordinary variable, until it is pasted again", () => {
    const pasted = takeOut(EMPTY_MEMORY, LARAVEL, known).memory;
    const back = putBack(pasted, "DB_HOST");
    expect(back.values).toEqual({ DB_HOST: "127.0.0.1" });
    expect(Object.hasOwn(back.lines, "DB_HOST")).toBe(false);
    expect(proposal(known, back)).not.toContain("DB_HOST");
    const again = takeOut(back, LARAVEL, known).memory;
    expect(again.values).toEqual({});
    expect(again.plain).toEqual([]);
  });

  it("a name that a database fills never reaches the variables, whatever it is called", () => {
    const owned = { STORE_ADDRESS: "toko", DB_HOST: "toko" };
    const pasted = { STORE_ADDRESS: "x", DB_HOST: "localhost", APP_NAME: "Toko" };
    const { memory, rest } = takeOut(EMPTY_MEMORY, pasted, [], owned);
    expect(rest).toEqual({ APP_NAME: "Toko" });
    expect(Object.keys(memory.lines)).toEqual(["STORE_ADDRESS", "DB_HOST"]);
    // They say nothing about a second database.
    expect(sourcesOf(memory.lines, [], owned)).toEqual([]);
  });

  it("a linked database takes its names out of everything that waits", () => {
    const pasted = putBack(takeOut(EMPTY_MEMORY, LARAVEL, known).memory, "DB_HOST");
    const after = covered(pasted, DB_NAMES);
    expect([after.lines, after.values]).toEqual([{}, {}]);
  });

  it("an address on this server suggests creating, another one the existing database", () => {
    const at = (host: string) => sourcesOf({ ...LARAVEL, DB_HOST: host }, []).map(suggestedChoice);
    expect(at("localhost")).toEqual(["create"]);
    expect(at("mysql")).toEqual(["create"]);
    expect(at("db.example.test")).toEqual(["existing"]);
  });

  it("parts and an address of other databases are two answers", () => {
    const url = `postgres://app:${SECRET}@db.example.test/toko?schema=public`;
    const sources = sourcesOf({ ...LARAVEL, DATABASE_URL: url }, []);
    expect(sources.map(({ names }) => names)).toEqual([DB_NAMES, ["DATABASE_URL"]]);
    expect(sources.map(({ database }) => database.connection.database)).toEqual([
      "toko_lama",
      "toko",
    ]);
    expect(sources.map(({ database }) => database.conflict)).toEqual([false, false]);
  });

  it("the address is used as it is when only it says everything", () => {
    const url = `postgres://app:${SECRET}@127.0.0.1/toko?schema=public`;
    const fields = {
      DB_HOST: "127.0.0.1",
      DB_DATABASE: "toko",
      DB_USERNAME: "app",
      DB_PASSWORD: SECRET,
    };
    const of = (lines: Record<string, string>) => sourcesOf(lines, []).map(connectionOf)[0];
    expect(of({ DATABASE_URL: url })).toMatchObject({ url, engine: "postgres", database: "toko" });
    // The addition would be lost in separate fields.
    expect(of({ ...fields, DATABASE_URL: url })?.url).toBe(url);
    expect(of({ ...fields, DATABASE_URL: url.split("?")[0] ?? "" })?.url).toBeNull();
    expect(of({ ...fields, DATABASE_URL: "" })).toMatchObject({ url: null, user: "app" });
  });
});

describe("a paste with more than one database", () => {
  const at = (rest: string) => `postgresql://app:${SECRET}@${rest}`;
  const pasted = (env: Record<string, string>, known: DatabaseVariable[] = []) =>
    takeOut(EMPTY_MEMORY, env, known).memory;
  const url = (name: string): DatabaseVariable => ({ name, part: "url" });

  it("two addresses: only the chosen one is filled, and the other waits for its own database", () => {
    const memory = pasted({
      DATABASE_URL: at("db1.example.test/toko"),
      ANALYTICS_URL: at("db2.example.test/analitik"),
    });
    expect(proposal([], memory, "DATABASE_URL")).toEqual(["DATABASE_URL"]);
    expect(proposal([], memory, "ANALYTICS_URL")).toEqual(["ANALYTICS_URL"]);

    // Connected: "Tambah database" starts with the other one.
    const owned = { DATABASE_URL: "toko" };
    const after = covered(memory, ["DATABASE_URL"]);
    const [next, ...more] = sourcesOf(after.lines, [], owned);
    expect(more).toEqual([]);
    expect(next && connectionOf(next)).toMatchObject({
      host: "db2.example.test",
      database: "analitik",
      password: SECRET,
    });
    expect(proposal([], after, undefined, owned)).toEqual(["ANALYTICS_URL"]);
  });

  it("two families", () => {
    const memory = pasted({
      MYSQL_HOST: "localhost",
      MYSQL_DATABASE: "toko",
      PGHOST: "db.example.test",
      PGDATABASE: "laporan",
    });
    expect(proposal([], memory, "PGHOST")).toEqual(["PGHOST", "PGDATABASE"]);
    expect(proposal([], memory, "MYSQL_HOST")).toEqual(["MYSQL_HOST", "MYSQL_DATABASE"]);
  });

  it("a pooler and the direct address: neither gets the address of the other", () => {
    const prisma = [url("DATABASE_URL"), url("DIRECT_URL")];
    const env = {
      DATABASE_URL: at("pooler.example.test:6543/postgres?pgbouncer=true"),
      DIRECT_URL: at("pooler.example.test:5432/postgres"),
    };
    const memory = pasted(env, prisma);
    expect(proposal(prisma, memory, "DATABASE_URL")).toEqual(["DATABASE_URL"]);
    expect(proposal(prisma, memory, "DIRECT_URL")).toEqual(["DIRECT_URL"]);
    // Without a paste both are of the one database that is made.
    expect(proposal(prisma, EMPTY_MEMORY)).toEqual(["DATABASE_URL", "DIRECT_URL"]);
    // A name of the repository that no line contradicts is filled too.
    const half = pasted({ ...env, DIRECT_URL: "" }, prisma);
    expect(proposal(prisma, half)).toEqual(["DATABASE_URL", "DIRECT_URL"]);
  });

  it("nothing is filled before one is chosen", () => {
    const memory = pasted({
      DATABASE_URL: at("a.example.test/a"),
      OTHER_URL: at("b.example.test/b"),
    });
    const sources = sourcesOf(memory.lines, []);
    expect(proposedVariables([url("DB_URL")], memory, sources, undefined, {})).toEqual([]);
  });

  it("every line that is not filled is named, with the reason", () => {
    const memory = pasted({
      DATABASE_URL: at("db1.example.test/toko"),
      ANALYTICS_URL: at("db2.example.test/analitik"),
      MYSQL_HOST: "",
    });
    const sources = sourcesOf(memory.lines, []);
    const left = (filled: string[], owned = {}) =>
      leftLines(Object.keys(memory.lines), sources, sources[0], filled, owned);
    expect(left(["DATABASE_URL"])).toEqual({
      other: ["ANALYTICS_URL"],
      same: [],
      unused: ["MYSQL_HOST"],
    });
    // The user took a name out, or gave a line of the other database to this one.
    expect(left(["ANALYTICS_URL"])).toEqual({
      other: [],
      same: [],
      unused: ["DATABASE_URL", "MYSQL_HOST"],
    });
    expect(left(["DATABASE_URL"], { MYSQL_HOST: "arsip" })).toEqual({
      other: ["ANALYTICS_URL"],
      same: [],
      unused: [],
    });
  });

  describe("a new database for two addresses", () => {
    const pair = (a: string, b: string) => sourcesOf({ DATABASE_URL: a, DIRECT_URL: b }, []);
    const url = (rest: string, login = `postgres:${SECRET}`) => `postgresql://${login}@${rest}`;
    const supabase = "aws-0-region.pooler.supabase.example.com";
    const neon = "ep-quiet-sea-123456";
    const region = "region.aws.neon.example.com";

    it.each([
      [
        "Supabase",
        url(`${supabase}:6543/postgres?pgbouncer=true`, `postgres.ref:${SECRET}`),
        url(`${supabase}:5432/postgres`, `postgres.ref:${SECRET}`),
      ],
      ["the same without a port", url("db.example.test:6543/toko"), url("db.example.test/toko")],
      ["Neon", url(`${neon}-pooler.${region}/toko`), url(`${neon}.${region}/toko`)],
      [
        "PgBouncer of one's own",
        url("bouncer.example.test:6432/toko?pgbouncer=true"),
        url("db.example.test/toko"),
      ],
    ])("%s: both names, with one word about it", (_, pooled, direct) => {
      for (const described of [pair(pooled, direct), pair(direct, pooled)]) {
        expect(described).toHaveLength(2);
        const sources = sourcesForCreate(described);
        expect(sources.map(({ names }) => names)).toEqual([["DATABASE_URL", "DIRECT_URL"]]);
        const filled = proposedVariables([], EMPTY_MEMORY, sources, sources[0], {});
        const names = filled.map(({ name }) => name);
        expect(names).toEqual(["DATABASE_URL", "DIRECT_URL"]);
        expect(mergedText(described, sources[0], names)).toBe(
          "DATABASE_URL dan DIRECT_URL diisi dengan database yang sama.",
        );
        // The user took one of them out.
        expect(mergedText(described, sources[0], ["DATABASE_URL"])).toBeNull();
      }
    });

    it.each([
      [
        "two hosts with other passwords",
        url("db1.example.test/postgres"),
        url("db2.example.test/postgres", "postgres:fake-other"),
      ],
      [
        "other passwords, also with a pooler",
        url(`${neon}-pooler.${region}/toko`),
        url(`other.${region}/toko`, "postgres:fake-other"),
      ],
      [
        "two hosts with the same login and password",
        url("db1.example.test/postgres"),
        url("db2.example.test/postgres"),
      ],
      ["two local ports", url("localhost:5432/postgres"), url("localhost:5433/postgres")],
      ["two poolers", url(`one-pooler.${region}/toko`), url(`two-pooler.${region}/toko`)],
      ["another name", url("db.example.test:6543/toko"), url("db.example.test:5432/analitik")],
      [
        "another login",
        url("db.example.test:6543/toko"),
        url("db.example.test:5432/toko", `reader:${SECRET}`),
      ],
    ])("%s: the user is asked", (_, a, b) => {
      const described = pair(a, b);
      expect(sourcesForCreate(described)).toEqual(described);
      expect(described).toHaveLength(2);
      expect(mergedText(described, described[0], ["DATABASE_URL"])).toBeNull();
    });
  });

  it("lines that agree with the chosen ones are no question, and are named as not filled", () => {
    const docker = { POSTGRES_USER: "app", POSTGRES_PASSWORD: SECRET, POSTGRES_DB: "toko" };
    const memory = pasted({ ...docker, DATABASE_URL: at("db:5432/toko") });
    const sources = sourcesOf(memory.lines, []);
    expect(sources).toHaveLength(1);
    expect(proposal([], memory)).toEqual(["DATABASE_URL"]);
    const names = Object.keys(memory.lines);
    expect(leftLines(names, sources, sources[0], ["DATABASE_URL"], {})).toEqual({
      other: [],
      same: Object.keys(docker),
      unused: [],
    });
    // Those of the repository are filled too: it is the same database.
    const known: DatabaseVariable[] = [{ name: "POSTGRES_DB", part: "database" }];
    expect(proposal(known, memory)).toEqual(["POSTGRES_DB", "DATABASE_URL"]);

    // Once connected they do not ask for a second database.
    const owned = { DATABASE_URL: "toko" };
    const after = covered(memory, ["DATABASE_URL"], Object.keys(docker));
    expect(Object.keys(after.lines)).toEqual(Object.keys(docker));
    expect(sourcesOf(waitingLines(after), [], owned)).toEqual([]);
    expect(takeOut(after, docker, []).memory.same).toEqual([]);
  });
});

describe("the name just before creating", () => {
  it("is used only if the user has seen it", () => {
    expect(nameTaken("toko", null, "toko")).toBe(false);
    expect(nameTaken("toko", "toko_2", "toko_2")).toBe(false);
    expect(nameTaken("toko", null, "toko_2")).toBe(true);
    expect(nameTaken("toko", "toko_2", "toko_3")).toBe(true);
  });
});

describe("what is saved", () => {
  it("an empty value does not wipe a saved one, and a database keeps its own", () => {
    const values = { APP_KEY: "", MAIL_PASSWORD: "", APP_NAME: "Toko", DB_HOST: "x" };
    expect(toSave(values, ["APP_KEY", "APP_NAME"], { DB_HOST: "toko" })).toEqual({
      MAIL_PASSWORD: "",
      APP_NAME: "Toko",
    });
  });
});

describe("proposal", () => {
  it("a database only if the repository shows a server", () => {
    expect(proposedChoice(undefined)).toBe("none");
    expect(proposedChoice(repository({ evidence: "SQLite di .env.example" }))).toBe("none");
    expect(proposedChoice(repository({ engine: "mysql" }))).toBe("create");
    // The names are known, the kind is not.
    expect(proposedChoice(repository({ variables: known }))).toBe("create");
  });

  it("says what it is based on", () => {
    expect(evidenceText(undefined)).toBeNull();
    expect(evidenceText(repository({ evidence: "SQLite di .env.example" }))).toBe(
      "Terdeteksi SQLite di .env.example.",
    );
    const evidence = "pustaka pg di package.json";
    expect(evidenceText(repository({ engine: "postgres", evidence }))).toBe(
      "Terdeteksi PostgreSQL dari pustaka pg di package.json.",
    );
  });

  it("the kind comes from the paste, the repository, or what runs already", () => {
    const [source] = sourcesOf(LARAVEL, []);
    const postgres = repository({ engine: "postgres" });
    const service = { engine: "mariadb", running: true } as never;
    expect(proposedEngine(source, postgres, [])).toBe("mariadb");
    expect(proposedEngine(undefined, postgres, [service])).toBe("postgres");
    expect(proposedEngine(undefined, undefined, [service])).toBe("mariadb");
    expect(proposedEngine(undefined, undefined, [])).toBe("postgres");
  });

  it("names of the paste are added to those of the repository", () => {
    const { memory } = takeOut(EMPTY_MEMORY, { DATABASE_URL: "mysql://localhost/a" }, known);
    expect(proposal(known, memory)).toEqual([...DB_NAMES, "DATABASE_URL"]);
  });

  it("the pasted scheme counts, not that of the example", () => {
    const scheme = (example: Partial<DatabaseVariable>, pasted: string) => {
      const known: DatabaseVariable[] = [{ name: "DATABASE_URL", part: "url", ...example }];
      const sources = sourcesOf({ DATABASE_URL: pasted }, known);
      return proposedVariables(known, EMPTY_MEMORY, sources, sources[0], {});
    };
    const filled = (scheme: string) => [{ name: "DATABASE_URL", part: "url", scheme }];
    const asyncpg = `postgresql+asyncpg://app:${SECRET}@db.example.test/toko`;
    expect(scheme({}, asyncpg)).toEqual(filled("postgresql+asyncpg"));
    expect(scheme({ scheme: "postgresql" }, asyncpg)).toEqual(filled("postgresql+asyncpg"));
    expect(scheme({ scheme: "mysql" }, "mysql2://app@localhost/toko")).toEqual(filled("mysql2"));
    // An empty line says nothing.
    expect(scheme({ scheme: "mysql2" }, "")).toEqual(filled("mysql2"));
  });

  it("a second database gets names of its own", () => {
    const owned = Object.fromEntries(DB_NAMES.map((name) => [name, "toko"]));
    expect(proposal(known, EMPTY_MEMORY, undefined, owned)).toEqual([]);
    for (const form of ["parts", "url"] as const)
      expect(variablesProblem(usualVariables(form, true), owned)).toBeNull();
    expect(variablesProblem(known, owned)).toBe("DB_CONNECTION sudah diatur oleh database toko.");
  });

  it("names are checked before anything is sent", () => {
    const named = (...names: string[]) => names.map((name) => ({ name, part: "url" as const }));
    expect(variablesProblem([], {})).toMatch(/paling sedikit satu/);
    expect(variablesProblem(named("1DB"), {})).toMatch(/tidak boleh diawali angka/);
    expect(variablesProblem(named("A", "A"), {})).toMatch(/dua kali/);
    expect(variablesProblem(named("A", "B"), {})).toBeNull();
  });

  it("names outside the example are only reported if there is an example", () => {
    const listed = [{ name: "DB_HOST", buildTime: false }];
    expect(unlistedNames(known, [])).toEqual([]);
    expect(unlistedNames(known, listed)).toEqual(DB_NAMES.filter((name) => name !== "DB_HOST"));
  });
});

describe("databases of the space", () => {
  const databases = [
    view("d1", "toko", "toko-api", ["DATABASE_URL"]),
    view("d2", "lama", null),
    view("d3", "toko_2", "kasir", ["DB_URL"]),
  ];
  it("the one of this app is found again by its link", () => {
    const linked = usedBy(databases, "toko-api");
    expect(linked.map(({ id }) => id)).toEqual(["d1"]);
    expect(ownedVariables(linked, "toko-api")).toEqual({ DATABASE_URL: "toko" });
    expect(usedBy(databases, "baru")).toEqual([]);
  });
  it("a new name in the list is free", () => {
    expect(freeName("arsip", databases)).toBe("arsip");
    expect(freeName("toko", databases)).toBe("toko_3");
    expect(freeName(" ", databases)).toBe("database");
  });
});

describe("the step in the draft", () => {
  let stored: Map<string, string>;
  beforeEach(() => {
    stored = new Map();
    vi.stubGlobal("localStorage", {
      getItem: (key: string) => stored.get(key) ?? null,
      setItem: (key: string, value: string) => stored.set(key, value),
      removeItem: (key: string) => stored.delete(key),
    });
  });
  const repo = { id: 7, fullName: "contoh/toko" };
  it("has an address of its own, and drafts from before it go on where they were", () => {
    expect(stepOf("database")).toBe("database");
    for (const step of ["database", "variables", "setup", "progress"]) {
      stored.set("panel-new-app:toko", JSON.stringify({ form: null, repo, step }));
      expect(resumeStep(readDraft("toko"), null)).toBe(step);
    }
  });
});

describe("newestFirst", () => {
  it("an answer counts unless a later question was answered before it", () => {
    const ask = newestFirst();
    const [look, submit] = [ask(), ask()];
    expect(submit()).toBe(true);
    // Asked while the name was still free, answered after "sudah dipakai".
    expect(look()).toBe(false);
    expect(ask()()).toBe(true);
  });

  it("answers in the order of the questions all count", () => {
    const ask = newestFirst();
    const [first, second] = [ask(), ask()];
    expect([first(), second()]).toEqual([true, true]);
  });
});
