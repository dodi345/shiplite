import { type ReactNode, useEffect, useState } from "react";
import {
  connectDatabase,
  createDatabase,
  type DatabaseChanged,
  type DatabaseLink,
  type DatabaseService,
  type DatabaseVariable,
  type DatabaseView,
  errorText,
  getDatabaseName,
  linkDatabase,
  type ServiceEngine,
} from "../../api";
import { ActionProblem } from "../../lib/action-problem";
import { databaseNameProblem, namesVisible, PART_LABELS, placeOf } from "../../lib/database-words";
import { splitDatabase } from "../../lib/env-database";
import { useSession } from "../../session";
import { Field, Segmented, Spinner } from "../../ui/controls";
import { BackupChoice } from "../databases/BackupNote";
import {
  type ConnectionDraft,
  ConnectionFields,
  connectionBody,
  connectionProblem,
  ENGINE_LABELS,
  emptyConnection,
  ServicePicker,
  serviceReady,
  TestResultView,
  type TestTarget,
  useDatabaseTest,
} from "../databases/parts";
import {
  connectionOf,
  freeName,
  nameTaken,
  newestFirst,
  type Source,
  type VariableForm,
} from "./database-setup";

/** The names to fill, checked just before anything is sent. */
export type Names = {
  /** Why nothing can be sent yet; null = it can. */
  problem: () => string | null;
};
/** Makes or finds the database, linked to the app. `tested` = its connection needs no other test. */
export type Attach = (
  make: (
    link: Required<Pick<DatabaseLink, "app" | "variables">> & DatabaseLink,
  ) => Promise<DatabaseChanged>,
  tested?: "ok" | "accepted",
) => Promise<void>;

type FormProps = { names: Names; busy: boolean; failure: ReactNode; attach: Attach };

const Problem = ({ children }: { children: ReactNode }) =>
  children ? (
    <p className="err" role="alert">
      {children}
    </p>
  ) : null;

const LOOK_MS = 400;

/** "Buat di server ini": only a name; user and password are made by the server. */
export function CreateForm({
  engine,
  onEngine,
  name: typed,
  onName,
  services,
  onServices,
  names,
  busy,
  failure,
  attach,
  children,
}: FormProps & {
  engine: ServiceEngine;
  onEngine: (engine: ServiceEngine) => void;
  name: string;
  onName: (name: string) => void;
  services: DatabaseService[];
  /** Read the services again. */
  onServices: () => void;
  children: ReactNode;
}) {
  const { session } = useSession();
  const [problem, setProblem] = useState<string | null>(null);
  /** The name on the server; `of` = the question it answers. */
  const [real, setReal] = useState<{ of: string; name: string | null; error?: string } | null>(
    null,
  );
  /** The button asks as well: an old answer must not hide that the name is taken. */
  const [askName] = useState(newestFirst);
  const name = typed.trim();
  const question = `${engine} ${name}`;
  const ready = serviceReady(services, engine);
  const product = services.find((service) => service.engine === engine)?.product ?? engine;
  const askable = ready && databaseNameProblem(name) === null;
  useEffect(() => {
    if (!askable) return;
    let alive = true;
    const timer = setTimeout(() => {
      const isNewest = askName();
      getDatabaseName(engine, name).then(
        ({ database }) => alive && isNewest() && setReal({ of: question, name: database }),
        (error) =>
          alive && isNewest() && setReal({ of: question, name: null, error: errorText(error) }),
      );
    }, LOOK_MS);
    return () => {
      alive = false;
      clearTimeout(timer);
    };
  }, [askable, engine, name, question, askName]);
  const answer = askable && real?.of === question ? real : null;
  const other = answer?.name && answer.name !== name ? answer.name : null;

  const submit = () => {
    if (busy || !ready) return;
    const found = databaseNameProblem(name) ?? names.problem();
    setProblem(found);
    if (found !== null) return;
    void attach(async (link) => {
      // Taken by someone else meanwhile, or not shown yet: the name is seen before it is used.
      const isNewest = askName();
      const { database } = await getDatabaseName(engine, name);
      if (nameTaken(name, other, database)) {
        if (isNewest()) setReal({ of: question, name: database });
        throw new ActionProblem(
          "Nama itu sudah dipakai. Periksa nama yang akan digunakan, lalu ulangi.",
        );
      }
      return createDatabase({ engine, name, ...link });
    });
  };
  return (
    <form
      noValidate
      onSubmit={(event) => {
        event.preventDefault();
        submit();
      }}
    >
      <ServicePicker
        engine={engine}
        onEngine={onEngine}
        services={services}
        manager={session.role === "manager"}
        onInstalled={onServices}
      />
      {services.some((service) => service.engine === engine && service.state === "blocked") && (
        <p className="new-note">
          Untuk memakai database yang sudah berjalan di server ini, pilih Pakai yang sudah ada.
        </p>
      )}
      <Field label="Nama database" hint="Pengguna dan kata sandinya dibuat otomatis.">
        <input
          name="database"
          value={typed}
          disabled={busy}
          autoComplete="off"
          autoCapitalize="none"
          spellCheck={false}
          onChange={(event) => {
            onName(event.target.value);
            setProblem(null);
          }}
        />
      </Field>
      <div role="status">
        {other && (
          <p className="new-note">
            Nama {name} sudah dipakai di server ini. Database dibuat dengan nama{" "}
            <strong>{other}</strong>.
          </p>
        )}
      </div>
      <Problem>{answer?.error}</Problem>
      {session.shared && namesVisible(engine, services) && (
        <p className="new-note">
          Nama database {ENGINE_LABELS[product]} terlihat oleh pengguna database lain di server ini.
          Isinya tidak.
        </p>
      )}
      {children}
      <Problem>{problem ?? failure}</Problem>
      <div className="acts new-do">
        <button type="submit" className="btn go" disabled={!ready} aria-disabled={busy}>
          {busy && <Spinner />}
          {busy ? "Membuat database…" : "Buat database"}
        </button>
      </div>
    </form>
  );
}

function draftOf(source: Source | undefined, engine: ServiceEngine): ConnectionDraft {
  const { url, port, ...fields } = source ? connectionOf(source) : { url: null, port: undefined };
  const kind = ("engine" in fields && fields.engine) || engine;
  return {
    ...emptyConnection(kind),
    ...fields,
    ...(port === undefined ? {} : { port: String(port) }),
    ...(url === null ? {} : { mode: "url" as const, url }),
  };
}

/** What the draft points at, also when it is one address. */
const readDraft = ({ mode, url, host, database }: ConnectionDraft) =>
  splitDatabase(
    mode === "url" ? { DATABASE_URL: url.trim() } : { DB_HOST: host, DB_DATABASE: database },
    [],
  ).database;

/** "Pakai yang sudah ada": one of this space, or any other by its address. Mounted again for another `source`. */
export function ExistingForm({
  source,
  engine,
  available,
  databases,
  names,
  busy,
  failure,
  attach,
  children,
}: FormProps & {
  /** From a pasted .env; it is tested at once. */
  source: Source | undefined;
  engine: ServiceEngine;
  /** Databases of the space that this app does not use yet. */
  available: DatabaseView[];
  databases: DatabaseView[];
  children: ReactNode;
}) {
  const [draft, setDraft] = useState(() => draftOf(source, engine));
  /** "" = by its address. */
  const [picked, setPicked] = useState(() => (source ? "" : (available[0]?.id ?? "")));
  const [problem, setProblem] = useState<string | null>(null);
  const [passed, setPassed] = useState(false);
  /** null = not chosen: on for this server, off for another. */
  const [daily, setDaily] = useState<boolean | null>(null);
  const { result, testing, installing, error, busy: untested, run, reset } = useDatabaseTest();
  const chosen = available.find(({ id }) => id === picked);
  const failed = !testing && !passed && !untested && (error !== null || result !== null);
  const target = (): TestTarget =>
    chosen ? { id: chosen.id } : { connection: connectionBody(draft) };

  // biome-ignore lint/correctness/useExhaustiveDependencies: once, for what the paste filled in
  useEffect(() => {
    if (source && connectionProblem(draft) === null) void run(target()).then(setPassed);
  }, []);

  const read = readDraft(draft);
  const backup = daily ?? read?.local ?? false;

  const change = (act: () => void) => {
    act();
    // The answer was about another database.
    setProblem(null);
    setPassed(false);
    reset();
  };
  const submit = async (anyway: boolean) => {
    if (busy || testing) return;
    const found = (chosen ? null : connectionProblem(draft)) ?? names.problem();
    setProblem(found);
    if (found !== null) return;
    if (!passed && !anyway) {
      if (!(await run(target()))) return;
      setPassed(true);
    }
    const make: Parameters<Attach>[0] = chosen
      ? (link) => linkDatabase(chosen.id, link)
      : (link) =>
          connectDatabase({
            ...link,
            name: freeName(read?.connection.database ?? "", databases),
            connection: connectionBody(draft),
            backup,
          });
    await attach(make, anyway ? "accepted" : "ok");
  };
  const fixed = busy || testing;
  return (
    <form
      noValidate
      onSubmit={(event) => {
        event.preventDefault();
        void submit(false);
      }}
    >
      {available.length > 0 && (
        <Field label="Database">
          <select
            name="existing"
            value={chosen ? picked : ""}
            disabled={fixed}
            onChange={(event) => change(() => setPicked(event.target.value))}
          >
            {available.map((database) => (
              <option key={database.id} value={database.id}>
                {database.name} ({ENGINE_LABELS[database.engine]}, {placeOf(database)})
              </option>
            ))}
            <option value="">Database lain, isi alamatnya</option>
          </select>
        </Field>
      )}
      {!chosen && (
        <ConnectionFields
          value={draft}
          disabled={fixed}
          onChange={(next) => change(() => setDraft(next))}
        />
      )}
      {children}
      {!chosen && <BackupChoice value={backup} disabled={fixed} onChange={setDaily} />}
      {result && !passed && (
        <div>
          <TestResultView result={result} />
        </div>
      )}
      <Problem>{problem ?? error ?? failure}</Problem>
      <div className="acts new-do">
        <p className="dim" role="status">
          {installing
            ? "Memasang alat database di server…"
            : testing
              ? "Menguji koneksi…"
              : busy
                ? "Menghubungkan…"
                : passed && "Koneksi berhasil."}
        </p>
        {failed && (
          <button type="button" className="btn" aria-disabled={busy} onClick={() => submit(true)}>
            Tetap hubungkan
          </button>
        )}
        <button type="submit" className="btn go" aria-disabled={fixed}>
          {fixed && <Spinner />}
          {passed ? "Hubungkan" : "Tes dan hubungkan"}
        </button>
      </div>
    </form>
  );
}

/** Which variables of the app get the values. */
export function VariableNames({
  variables,
  unknown,
  form,
  onForm,
  onChange,
  unlisted,
  taken,
  replace,
  onReplace,
  disabled,
}: {
  variables: DatabaseVariable[];
  /** Neither the repository nor a paste shows the names, so the user says which form the app reads. */
  unknown: boolean;
  form: VariableForm;
  onForm: (form: VariableForm) => void;
  onChange: (variables: DatabaseVariable[]) => void;
  /** Names that .env.example does not have. */
  unlisted: string[];
  /** Names that have a value already. */
  taken: string[];
  replace: boolean;
  onReplace: (replace: boolean) => void;
  disabled: boolean;
}) {
  const names = variables.map(({ name }) => name.trim()).filter(Boolean);
  return (
    <div className="new-names">
      <h3>Variabel yang diisi otomatis</h3>
      {unknown && (
        <>
          <p className="new-note">
            Nama variabelnya tidak diketahui. Pilih bentuk yang dibaca aplikasi Anda.
          </p>
          <div className="new-form">
            <Segmented
              label="Bentuk variabel"
              value={form}
              options={[
                ["parts", "Isian terpisah"],
                ["url", "Satu alamat"],
              ]}
              onChange={(next) => disabled || onForm(next)}
            />
          </div>
        </>
      )}
      <p className="new-note">
        <code>{names.join(", ") || "Belum ada"}</code>
      </p>
      {unlisted.length > 0 && (
        <p className="new-hint new-unlisted" role="status">
          {unlisted.length === names.length && names.length > 1
            ? "Nama-nama ini"
            : unlisted.join(", ")}{" "}
          tidak tercantum di .env.example. Pastikan aplikasi membacanya.
        </p>
      )}
      <details>
        <summary>Ubah nama variabel</summary>
        <p className="new-hint">Kosongkan yang tidak diperlukan aplikasi.</p>
        <div className="db-names">
          {variables.map(({ name, part }, at) => (
            // biome-ignore lint/suspicious/noArrayIndexKey: rows are only edited, never moved
            <label key={at}>
              <span>{PART_LABELS[part]}</span>
              <input
                className="mono"
                value={name}
                disabled={disabled}
                autoComplete="off"
                autoCapitalize="none"
                spellCheck={false}
                onChange={(event) =>
                  onChange(
                    variables.map((old, i) =>
                      i === at ? { ...old, name: event.target.value } : old,
                    ),
                  )
                }
              />
            </label>
          ))}
        </div>
      </details>
      {taken.length > 0 && (
        <label className="c">
          <input
            type="checkbox"
            name="replace"
            checked={replace}
            disabled={disabled}
            onChange={(event) => onReplace(event.target.checked)}
          />
          <span>
            Ganti nilai yang sudah tersimpan
            <small>{taken.join(", ")} sudah berisi nilai.</small>
          </span>
        </label>
      )}
    </div>
  );
}
