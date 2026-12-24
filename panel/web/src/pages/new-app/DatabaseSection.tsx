import { type ReactNode, useCallback, useEffect, useRef, useState } from "react";
import { type DatabaseView, getDatabases, getEnv, type Inspection } from "../../api";
import { sentence } from "../../format";
import { ActionProblem } from "../../lib/action-problem";
import { answerLost } from "../../lib/backup-outcome";
import { isUsable, placeOf, usedBy } from "../../lib/database-words";
import type { DotenvProblem } from "../../lib/dotenv";
import { useToast } from "../../toast";
import { Card, Notice, Pill, Spinner } from "../../ui/controls";
import { useUnlock } from "../../ui/dialog";
import { problemText } from "../../ui/jobs";
import { Lines, Paste } from "../app/Env";
import { useLive } from "../app/use-live";
import { BackupNote } from "../databases/BackupNote";
import { ENGINE_LABELS, TestResultView, useDatabaseTest } from "../databases/parts";
import { type Attach, CreateForm, ExistingForm, type Names, VariableNames } from "./DatabaseForms";
import { DatabaseLines } from "./DatabaseLines";
import {
  covered,
  type DatabaseChoice,
  evidenceText,
  leftLines,
  mergedText,
  ownedVariables,
  proposedChoice,
  proposedEngine,
  proposedVariables,
  putBack,
  type Remember,
  type SetupMemory,
  sourcesForCreate,
  sourcesOf,
  suggestedChoice,
  takeOut,
  unlistedNames,
  usualVariables,
  type VariableForm,
  variablesProblem,
  waitingLines,
} from "./database-setup";

const CHOICES: [DatabaseChoice, string, string][] = [
  ["none", "Tidak pakai database", "Juga untuk aplikasi yang memakai SQLite."],
  ["create", "Buat di server ini", "Cukup isi namanya."],
  ["existing", "Pakai yang sudah ada", "Di server ini atau di layanan lain."],
];
const LABELS = Object.fromEntries(CHOICES.map(([choice, label]) => [choice, label]));

type Tested = "ok" | "accepted";
/** Where the section stands, for the buttons below it. */
export type SectionState = {
  /** Nothing is needed any more: no database, or all of them can be reached. */
  ready: boolean;
  linked: boolean;
};

/** The databases of an app that is being set up. What is linked is read from the server, so a reload never makes a second. */
export function DatabaseSection({
  app,
  inspection,
  memory,
  remember,
  paste = false,
  children,
}: {
  app: string;
  /** null = set up by hand. */
  inspection: Inspection | null;
  memory: SetupMemory;
  remember: Remember;
  /** A whole .env can be pasted here; elsewhere on the page there is no place for it. */
  paste?: boolean;
  children?: (state: SectionState) => ReactNode;
}) {
  const list = useLive(getDatabases, null);
  const env = useLive(
    useCallback(() => getEnv(app), [app]),
    null,
  );
  const reload = () => {
    list.reload();
    env.reload();
  };
  const { unlocked, ask } = useUnlock(app);
  const toast = useToast();
  const [made, setMade] = useState<DatabaseView[]>([]);
  const [tested, setTested] = useState<Record<string, Tested>>({});
  /** "Tambah database" was pressed; null = the choice is not made yet. */
  const [second, setSecond] = useState<DatabaseChoice | null>(null);
  const [typedName, setTypedName] = useState<string | null>(null);
  const [typedEngine, setTypedEngine] = useState<"postgres" | "mariadb" | null>(null);
  /** Which of the contradicting lines counts, by its names. */
  const [preferred, setPreferred] = useState<string | null>(null);
  const [edited, setEdited] = useState<ReturnType<typeof usualVariables> | null>(null);
  const [form, setForm] = useState<VariableForm>("parts");
  const [replace, setReplace] = useState(false);
  const [failure, setFailure] = useState<ReactNode>(null);
  const [round, setRound] = useState(0);
  /** About lines of the last paste; they name variables, never values. */
  const [notes, setNotes] = useState<DotenvProblem[]>([]);

  const known = inspection?.database?.variables ?? [];
  // Its answer is shown at once; the list follows.
  const databases = [
    ...(list.data?.databases ?? []).filter(({ id }) => made.every((one) => one.id !== id)),
    ...made,
  ];
  const linked = usedBy(databases, app);
  const count = linked.length;
  const adding = count === 0 || second !== null;

  // Made while this section was not shown, or just now: the list has the answer.
  const working = useRef(memory.working);
  // biome-ignore lint/correctness/useExhaustiveDependencies: only when the work ends
  useEffect(() => {
    if (working.current && !memory.working) reload();
    working.current = memory.working;
  }, [memory.working]);
  // A database was added: what was filled in belongs to it.
  // biome-ignore lint/correctness/useExhaustiveDependencies: for every other number of databases
  useEffect(() => {
    setSecond(null);
    setTypedName(null);
    setTypedEngine(null);
    setEdited(null);
    setReplace(false);
    setFailure(null);
  }, [count]);
  // biome-ignore lint/correctness/useExhaustiveDependencies: for every paste
  useEffect(() => {
    setPreferred(null);
    setEdited(null);
  }, [memory.round]);

  // What had the focus is gone: after a paste it is closed, and the form is no longer there after its database was added.
  const pasted = useRef<HTMLElement>(null);
  useEffect(() => {
    if (round > 0) pasted.current?.focus();
  }, [round]);
  const added = useRef(false);
  const linkedList = useRef<HTMLUListElement>(null);
  useEffect(() => {
    if (!added.current || adding || count === 0) return;
    added.current = false;
    const now = document.activeElement;
    if (now === null || now === document.body || now.matches("main")) linkedList.current?.focus();
  }, [adding, count]);

  if (!list.data || !env.data) {
    const error = list.error ?? env.error;
    return (
      <>
        {error === null ? (
          <p className="page-state" role="status">
            Memuat database…
          </p>
        ) : (
          <div className="new-gap">
            <Notice
              status="bad"
              title="Daftar database tidak dapat dimuat"
              action={
                <button type="button" className="btn sm" onClick={reload}>
                  Coba lagi
                </button>
              }
            >
              {error}
            </Notice>
          </div>
        )}
        {error !== null && children?.({ ready: false, linked: false })}
      </>
    );
  }
  const { services } = list.data;
  const { keys, locked = {} } = env.data;

  const owned = {
    ...Object.fromEntries(Object.entries(locked).map(([name, { name: by }]) => [name, by])),
    ...ownedVariables(linked, app),
  };
  const lines = Object.keys(memory.lines);
  const choice: DatabaseChoice =
    count > 0 ? (second ?? "create") : (memory.choice ?? proposedChoice(inspection?.database));
  const waiting = waitingLines(memory);
  const described = sourcesOf(waiting, known, owned);
  const sources = choice === "create" ? sourcesForCreate(described) : described;
  const source =
    sources.length > 1 ? sources.find(({ names }) => names.join() === preferred) : sources[0];

  /** The lines are of more than one database, and none of them is chosen. */
  const undecided = sources.length > 0 && source === undefined;
  // The names, and the consent to replace their values, were for the other choice.
  const startOver = () => {
    setFailure(null);
    setEdited(null);
    setReplace(false);
  };
  const choose = (next: DatabaseChoice) => {
    startOver();
    if (count > 0) setSecond(next);
    else remember((old) => ({ ...old, choice: next }));
  };

  const proposal = proposedVariables(known, memory, sources, source, owned);
  const unknown = !undecided && proposal.length === 0;
  const variables = edited ?? (unknown ? usualVariables(form, count > 0) : proposal);
  const chosen = variables
    .map((variable) => ({ ...variable, name: variable.name.trim() }))
    .filter(({ name }) => name !== "");
  const taken = chosen
    .map(({ name }) => name)
    .filter((name) => keys.includes(name) && !Object.hasOwn(owned, name));
  const names: Names = {
    problem: () =>
      undecided
        ? "Pilih dahulu baris database yang dipakai."
        : (variablesProblem(chosen, owned) ??
          (taken.length > 0 && !replace
            ? "Setujui penggantian nilai yang sudah tersimpan untuk melanjutkan."
            : null)),
  };

  const attach: Attach = async (make, result) => {
    if (memory.working) return;
    setFailure(null);
    if (!unlocked && !(await ask())) return;
    remember((old) => ({ ...old, working: true }));
    added.current = true;
    try {
      // Another tab may have made it, or an answer that was lost: then the list shows it, and nothing is made again.
      const now = usedBy((await getDatabases()).databases, app);
      if (now.every(({ id }) => linked.some((old) => old.id === id))) {
        const link = { app, variables: chosen, ...(taken.length > 0 && { replace: true }) };
        const { database, restart } = await make(link);
        if (restart?.reverted)
          throw new ActionProblem(
            `Perubahan dibatalkan karena ${app} gagal dimulai ulang. ${sentence(restart.error)}`,
          );
        if (restart && !restart.ok)
          toast.show({
            tone: "bad",
            title: `${database.name} terhubung, tetapi ${app} gagal dimulai ulang`,
            description: `${sentence(restart.error)} Periksa tab Log.`,
          });
        if (result) setTested((old) => ({ ...old, [database.id]: result }));
        setMade((old) => [...old.filter(({ id }) => id !== database.id), database]);
        remember((old) =>
          covered(
            old,
            chosen.map(({ name }) => name),
            left.same,
          ),
        );
      }
    } catch (error) {
      setFailure(
        !(error instanceof ActionProblem) && answerLost(error)
          ? "Jawaban server tidak diterima. Jika databasenya sudah dibuat, halaman ini menampilkannya. Jika belum, coba lagi."
          : problemText(error),
      );
    } finally {
      remember((old) => ({ ...old, working: false }));
    }
  };

  const busy = memory.working;
  const shared = { names, busy, failure, attach };
  const variableNames = !undecided && (
    <VariableNames
      variables={variables}
      unknown={unknown}
      form={form}
      onForm={(next) => {
        setForm(next);
        setEdited(null);
      }}
      onChange={setEdited}
      unlisted={unlistedNames(chosen, inspection?.envNames ?? [])}
      taken={taken}
      replace={replace}
      onReplace={setReplace}
      disabled={busy}
    />
  );
  const engine = typedEngine ?? proposedEngine(source, inspection?.database, services);
  const suggested = source && suggestedChoice(source);
  const others = Object.keys(memory.values).length;
  const merged = mergedText(
    described,
    source,
    chosen.map(({ name }) => name),
  );
  const isOwned = (name: string) => Object.hasOwn(owned, name);
  /** No line can be of a database that is still to be added. */
  const settled = Object.keys(waiting).every(isOwned);
  const left = leftLines(
    Object.keys(waiting),
    sources,
    source,
    chosen.map(({ name }) => name),
    owned,
  );
  const filling = adding && choice !== "none" && !undecided && !settled;
  const linesText = () => {
    if (lines.every(isOwned)) return "Sudah diatur oleh database yang terhubung.";
    if (settled)
      return "Milik database yang sudah terhubung, tetapi tidak diisi. Jadikan variabel biasa jika aplikasi memerlukannya.";
    if (!adding)
      return "Belum dipakai. Pilih Tambah database untuk database lain, atau jadikan variabel biasa.";
    if (choice === "none") {
      if (sources.length > 1)
        return "Periksa pilihan Anda. Barisnya menunjuk database yang berbeda.";
      return suggested === "existing"
        ? "Periksa pilihan Anda. Alamatnya di luar server ini."
        : "Periksa pilihan Anda. Alamatnya di server yang sama dengan aplikasi.";
    }
    if (undecided) return "Pilih di bawah baris mana yang dipakai.";
    return choice === "create"
      ? "Nama databasenya dipakai di bawah. Alamat, pengguna, dan kata sandi yang lama tidak dipakai."
      : "Isinya dipakai untuk koneksi di bawah.";
  };

  return (
    <>
      {paste && (
        <details className="new-paste new-top" key={round}>
          <summary ref={pasted}>Tempel isi berkas .env</summary>
          <Paste
            app={app}
            keys={keys}
            unlocked={unlocked}
            setup
            words={{
              action: "Baca isi .env",
              hint: "Baris database dipakai di langkah ini. Variabel lainnya diteruskan ke langkah Variabel.",
            }}
            take={(values, about) => {
              const { memory: next, rest } = takeOut(memory, values, known, owned);
              setNotes(about);
              remember(() => ({ ...next, values: { ...next.values, ...rest } }));
              setRound(round + 1);
              return {};
            }}
            reload={reload}
            onSaved={reload}
          />
        </details>
      )}
      {paste && others > 0 && (
        <p className="new-note" role="status">
          {others} variabel lain diteruskan ke langkah Variabel dan disimpan di sana.
        </p>
      )}
      {notes.length > 0 && (
        <div className="new-note" role="status">
          <Lines items={notes} />
        </div>
      )}
      <DatabaseLines
        names={lines}
        owned={owned}
        check={!settled && (!filling || left.other.length + left.unused.length > 0)}
        onBack={(name) => {
          setEdited((old) => old?.filter((variable) => variable.name !== name) ?? null);
          remember((old) => putBack(old, name));
        }}
        action={
          adding && choice === "none" && suggested ? (
            <button type="button" className="btn sm" onClick={() => choose(suggested)}>
              {LABELS[suggested]}
            </button>
          ) : undefined
        }
      >
        {linesText()}
        {filling && merged && <span className="new-line">{merged}</span>}
        {filling && left.other.length > 0 && (
          <span className="new-line">
            {left.other.join(", ")} menunjuk database lain dan belum dipakai. Setelah database ini
            terhubung, pilih Tambah database.
          </span>
        )}
        {filling && left.same.length > 0 && (
          <span className="new-line">
            {left.same.join(", ")} menunjuk database yang sama, tetapi tidak diisi. Jadikan variabel
            biasa jika aplikasi memerlukannya.
          </span>
        )}
        {filling && left.unused.length > 0 && (
          <span className="new-line">
            {left.unused.join(", ")} tidak diisi oleh database ini. Jadikan variabel biasa jika
            aplikasi memerlukannya.
          </span>
        )}
      </DatabaseLines>
      {count > 0 && (
        <Card title={count === 1 ? "Database aplikasi ini" : `${count} database aplikasi ini`}>
          <ul className="list new-linked" ref={linkedList} tabIndex={-1}>
            {linked.map((database) => (
              <LinkedDatabase
                key={database.id}
                app={app}
                database={database}
                tested={tested[database.id]}
                onTested={() => setTested((old) => ({ ...old, [database.id]: "ok" }))}
              />
            ))}
          </ul>
          <footer>
            <span>
              Jika penambahan aplikasi dibatalkan, databasenya tetap ada di menu Database.
            </span>
            {!adding && (
              <button
                type="button"
                className="btn sm"
                onClick={() => setSecond(sources[0] ? suggestedChoice(sources[0]) : "create")}
              >
                Tambah database
              </button>
            )}
          </footer>
        </Card>
      )}
      {adding && (
        <Card
          title={count > 0 ? "Database lain" : "Database"}
          text={
            count > 0
              ? "Untuk aplikasi yang memakai lebih dari satu database."
              : (evidenceText(inspection?.database) ?? "Pilih database yang dipakai aplikasi ini.")
          }
          actions={
            count > 0 && (
              <button
                type="button"
                className="btn sm"
                disabled={busy}
                onClick={() => {
                  startOver();
                  setSecond(null);
                }}
              >
                Batal
              </button>
            )
          }
          pad
        >
          <fieldset className="db-choice new-cards">
            <legend className="sr-only">Database aplikasi</legend>
            {CHOICES.filter(([value]) => count === 0 || value !== "none").map(
              ([value, label, text]) => (
                <label key={value}>
                  <input
                    type="radio"
                    name="database-choice"
                    checked={choice === value}
                    disabled={memory.working}
                    onChange={() => choose(value)}
                  />
                  <span>
                    {label}
                    <small>{text}</small>
                  </span>
                </label>
              ),
            )}
          </fieldset>
          {choice !== "none" && sources.length > 1 && (
            <fieldset className="app-choice new-sources">
              <legend>Baris itu menunjuk database yang berbeda. Mana yang dipakai?</legend>
              {sources.map(({ names }) => (
                <label key={names.join()} className="c">
                  <input
                    type="radio"
                    name="database-source"
                    checked={preferred === names.join()}
                    disabled={busy}
                    onChange={() => {
                      setPreferred(names.join());
                      setEdited(null);
                      setReplace(false);
                    }}
                  />
                  <code>{names.join(", ")}</code>
                </label>
              ))}
            </fieldset>
          )}
          {choice === "create" && (
            <CreateForm
              {...shared}
              engine={engine}
              onEngine={setTypedEngine}
              name={
                typedName ??
                source?.database.connection.database ??
                (count === 0 && inspection?.database?.name ? inspection.database.name : app)
              }
              onName={setTypedName}
              services={services}
              onServices={list.reload}
            >
              {variableNames}
              <BackupNote />
            </CreateForm>
          )}
          {choice === "existing" && (
            <ExistingForm
              {...shared}
              key={`${memory.round} ${source?.names[0]}`}
              source={source}
              engine={engine}
              available={databases.filter(
                (database) => isUsable(database) && linked.every(({ id }) => id !== database.id),
              )}
              databases={databases}
            >
              {variableNames}
            </ExistingForm>
          )}
        </Card>
      )}
      {children?.({
        ready:
          !memory.working &&
          (count > 0 ? linked.every(({ id }) => tested[id] !== undefined) : choice === "none"),
        linked: count > 0,
      })}
    </>
  );
}

/** A linked database is tested when it is shown, unless that was done just before. */
function LinkedDatabase({
  app,
  database,
  tested,
  onTested,
}: {
  app: string;
  database: DatabaseView;
  tested: Tested | undefined;
  onTested: () => void;
}) {
  const { id, name, engine, links } = database;
  const { result, testing, installing, error, busy, run } = useDatabaseTest();
  const failed = !busy && (result !== null || error !== null);
  const test = async () => {
    if (await run({ id })) onTested();
  };
  // biome-ignore lint/correctness/useExhaustiveDependencies: once for each database
  useEffect(() => {
    if (tested === undefined) void test();
  }, [id]);
  const variables = links.find((link) => link.app === app)?.variables ?? [];
  return (
    <li>
      <div>
        <strong>{name}</strong>
        <p className="dim sm-t">
          {ENGINE_LABELS[engine]}, {placeOf(database)}
        </p>
        <p className="dim sm-t">
          Mengisi <code>{variables.map((variable) => variable.name).join(", ")}</code>
        </p>
        {result && tested !== "ok" && <TestResultView result={result} />}
        {error && (
          <p className={busy ? "dim sm-t" : "err"} role={busy ? "status" : "alert"}>
            {error}
          </p>
        )}
      </div>
      <div className="acts">
        {testing ? (
          <span className="dim new-testing" role="status">
            <Spinner />
            {installing ? "Memasang alat database…" : "Menguji koneksi…"}
          </span>
        ) : tested === "ok" ? (
          <Pill status="ok">Terhubung</Pill>
        ) : (
          <>
            <Pill status={failed ? "bad" : "warn"}>
              {failed ? "Koneksi gagal" : "Belum teruji"}
            </Pill>
            <button type="button" className="btn sm" onClick={test}>
              Tes lagi
            </button>
          </>
        )}
      </div>
    </li>
  );
}
