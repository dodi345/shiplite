import { type ReactNode, useCallback, useEffect, useId, useRef, useState } from "react";
import {
  type ConnectionInput,
  type DatabaseEngine,
  type DatabaseService,
  type DatabaseTest,
  type DatabaseTls,
  type DatabaseTool,
  getDatabaseOverview,
  installDatabaseService,
  installDatabaseTool,
  type JobView,
  type ServiceEngine,
  testDatabase,
  testNewDatabase,
} from "../../api";
import { bytes, sentence } from "../../format";
import { ActionProblem } from "../../lib/action-problem";
import { createQueue, isTestBusy, whenFree } from "../../lib/database-test-queue";
import { splitDatabase } from "../../lib/env-database";
import { jobEnd } from "../../lib/job-result";
import { useOverview } from "../../overview";
import { Field, Notice, Segmented, Spinner, Tick } from "../../ui/controls";
import { JobLog } from "../../ui/job-log";
import { problemText, useJob } from "../../ui/jobs";
import { useLive } from "../app/use-live";
import { useOnReturn } from "../app/use-return";

// Parts shared by the Database pages and the database step of "Tambah aplikasi".

export const ENGINE_LABELS: Record<DatabaseEngine, string> = {
  postgres: "PostgreSQL",
  mariadb: "MariaDB",
  mysql: "MySQL",
};
const ENGINES = Object.keys(ENGINE_LABELS) as DatabaseEngine[];
/** What a backup of this engine can be restored into; the same rule as serviceOf in the engine of Shiplite. */
export const familyOf = (engine: DatabaseEngine): DatabaseEngine[] =>
  engine === "postgres" ? ["postgres"] : ["mysql", "mariadb"];
const PORTS: Record<DatabaseEngine, string> = { postgres: "5432", mariadb: "3306", mysql: "3306" };

// ---- An existing database ---------------------------------------------------------------------

/** Holds a password: keep it in component state only. */
export type ConnectionDraft = {
  mode: "fields" | "url";
  engine: DatabaseEngine;
  host: string;
  port: string;
  database: string;
  user: string;
  password: string;
  url: string;
  tls: DatabaseTls;
  /** Certificate (PEM) of the provider; "" = those of the server. */
  ca: string;
};

export const emptyConnection = (engine: DatabaseEngine): ConnectionDraft => ({
  mode: "fields",
  engine,
  host: "",
  port: PORTS[engine],
  database: "",
  user: "",
  password: "",
  url: "",
  tls: "verify",
  ca: "",
});

const readUrl = (url: string) => splitDatabase({ DATABASE_URL: url.trim() }, []).database;
/** The database that the draft points at, and whether it is on this server; for a draft without a problem. */
export const readConnection = ({ mode, url, host, database }: ConnectionDraft) =>
  mode === "url"
    ? readUrl(url)
    : splitDatabase({ DB_HOST: host.trim(), DB_DATABASE: database.trim() }, []).database;
/** Its name and server in one line, for a question about it. */
export function targetText(draft: ConnectionDraft): string {
  const { database, host, port } = readConnection(draft)?.connection ?? {};
  const at = draft.mode === "url" ? port : draft.port.trim();
  return `${database} di ${host}${at ? `:${at}` : ""}`;
}
const isLoopback = (host: string) => /^(?:localhost|127(?:\.\d{1,3}){3}|::1)$/i.test(host.trim());
/** Traffic that never leaves the server is not encrypted, so there is nothing to choose. */
const staysHere = ({ mode, host, url }: ConnectionDraft) =>
  isLoopback(mode === "url" ? (readUrl(url)?.connection.host ?? "") : host);

/** The first thing to correct; null = it can be sent. Never repeats what was typed. */
export function connectionProblem(
  draft: ConnectionDraft,
  engines: DatabaseEngine[] = ENGINES,
): string | null {
  if (draft.mode === "url") {
    if (draft.url.trim() === "") return "Isi alamat database.";
    const read = readUrl(draft.url);
    if (!read?.engine) return "Alamat harus diawali postgres:// atau mysql://.";
    if (!engines.includes(read.engine))
      return `Hanya ${engines.map((engine) => ENGINE_LABELS[engine]).join(" atau ")} yang dapat dipakai di sini, jadi alamat harus diawali ${engines[0]}://.`;
    if (!read.connection.host) return "Alamat itu belum memuat alamat server.";
    if (!read.connection.user) return "Alamat itu belum memuat nama pengguna.";
    if (!read.connection.database) return "Alamat itu belum memuat nama database.";
  } else {
    const port = Number(draft.port);
    if (draft.host.trim() === "") return "Isi alamat server.";
    if (/[\s/@]/.test(draft.host.trim()))
      return "Alamat server hanya berisi nama atau IP, tanpa awalan dan tanpa nama database.";
    if (!/^\d+$/.test(draft.port.trim()) || port < 1 || port > 65535)
      return "Port harus berupa angka 1 sampai 65535.";
    if (draft.database.trim() === "") return "Isi nama database.";
    if (draft.user.trim() === "") return "Isi nama pengguna.";
  }
  if (sentCa(draft) !== null && !/-----BEGIN CERTIFICATE-----/.test(draft.ca))
    return "Sertifikat harus diawali -----BEGIN CERTIFICATE-----.";
  return null;
}

const sentTls = (draft: ConnectionDraft): DatabaseTls => (staysHere(draft) ? "off" : draft.tls);
const sentCa = (draft: ConnectionDraft): string | null =>
  sentTls(draft) === "verify" && draft.ca.trim() !== "" ? draft.ca.trim() : null;

/** What is sent to the server; only for a draft without a problem. */
export function connectionBody(draft: ConnectionDraft): ConnectionInput {
  const tls = sentTls(draft);
  const ca = sentCa(draft);
  if (draft.mode === "url") return { url: draft.url.trim(), tls, ...(ca === null ? {} : { ca }) };
  return {
    engine: draft.engine,
    host: draft.host.trim(),
    port: Number(draft.port),
    database: draft.database.trim(),
    user: draft.user.trim(),
    password: draft.password,
    tls,
    ca,
    options: "",
  };
}

const PLAIN = { autoComplete: "off", autoCapitalize: "none", spellCheck: false };

export function ConnectionFields({
  value,
  engines = ENGINES,
  onChange,
  disabled = false,
}: {
  value: ConnectionDraft;
  /** What can be chosen; a single one is only said. */
  engines?: DatabaseEngine[];
  onChange: (next: ConnectionDraft) => void;
  disabled?: boolean;
}) {
  const set = (part: Partial<ConnectionDraft>) => onChange({ ...value, ...part });
  const text = (key: "host" | "port" | "database" | "user" | "password" | "url") => ({
    ...PLAIN,
    value: value[key],
    disabled,
    onChange: (event: { target: { value: string } }) => set({ [key]: event.target.value }),
  });
  return (
    <>
      <div className="db-mode">
        <Segmented
          label="Cara mengisi"
          value={value.mode}
          options={[
            ["fields", "Isian terpisah"],
            ["url", "Satu alamat"],
          ]}
          onChange={(mode) => disabled || set({ mode })}
        />
      </div>
      {value.mode === "url" ? (
        <Field
          label="Alamat database"
          hint="Misalnya postgres://pengguna:kata-sandi@server:5432/nama. Isinya disembunyikan karena memuat kata sandi."
        >
          <input type="password" {...text("url")} />
        </Field>
      ) : (
        <>
          {engines.length === 1 ? (
            <p className="db-engine">
              Jenis: <strong>{ENGINE_LABELS[value.engine]}</strong>
            </p>
          ) : (
            <Field label="Jenis">
              <select
                value={value.engine}
                disabled={disabled}
                onChange={(event) => {
                  const engine = event.target.value as DatabaseEngine;
                  const usual = value.port === "" || value.port === PORTS[value.engine];
                  set({ engine, ...(usual ? { port: PORTS[engine] } : {}) });
                }}
              >
                {engines.map((engine) => (
                  <option key={engine} value={engine}>
                    {ENGINE_LABELS[engine]}
                  </option>
                ))}
              </select>
            </Field>
          )}
          <div className="pair db-address">
            <Field label="Alamat server">
              <input placeholder="db.example.com" {...text("host")} />
            </Field>
            <Field label="Port">
              <input inputMode="numeric" {...text("port")} />
            </Field>
          </div>
          <Field label="Nama database">
            <input {...text("database")} />
          </Field>
          <div className="pair">
            <Field label="Pengguna">
              <input {...text("user")} />
            </Field>
            <Field label="Kata sandi">
              <input type="password" {...text("password")} />
            </Field>
          </div>
        </>
      )}
      {!staysHere(value) && (
        <>
          <Field label="Enkripsi">
            <select
              value={value.tls}
              disabled={disabled}
              onChange={(event) => set({ tls: event.target.value as DatabaseTls })}
            >
              <option value="verify">Wajib, sertifikat diperiksa</option>
              <option value="unverified">Wajib, sertifikat tidak diperiksa</option>
              <option value="off">Tanpa enkripsi</option>
            </select>
          </Field>
          {value.tls !== "verify" && (
            <p className="db-note" role="status">
              {value.tls === "off"
                ? "Pihak lain di jaringan dapat membaca kata sandi dan isi data."
                : "Shiplite tidak dapat memastikan bahwa yang dihubungi memang server database Anda."}
            </p>
          )}
          {value.tls === "verify" && (
            <details className="db-ca">
              <summary>Sertifikat penyedia</summary>
              <Field
                label="Isi sertifikat (PEM)"
                hint="Hanya diperlukan jika penyedia database memberikan sertifikat sendiri."
              >
                <textarea
                  {...PLAIN}
                  value={value.ca}
                  disabled={disabled}
                  placeholder="-----BEGIN CERTIFICATE-----"
                  onChange={(event) => set({ ca: event.target.value })}
                />
              </Field>
            </details>
          )}
        </>
      )}
    </>
  );
}

// ---- The service on this server ---------------------------------------------------------------

/** Databases can be created in it now. */
export const serviceReady = (services: DatabaseService[], engine: ServiceEngine): boolean =>
  services.some(
    (service) =>
      service.engine === engine &&
      service.running &&
      (service.state === "ours" || service.state === "existing"),
  );

/** "PostgreSQL 16.4"; MySQL where the server has that in place of MariaDB. */
export const serviceName = ({
  product,
  version,
}: Pick<DatabaseService, "product" | "version">): string =>
  [ENGINE_LABELS[product], version].filter(Boolean).join(" ");

/** Download and disk space of the Ubuntu packages, in MB. */
const SIZES: Record<ServiceEngine, [number, number]> = { postgres: [91, 353], mariadb: [35, 265] };
const SMALL_SERVER = 1.5 * 1024 ** 3;

function serviceState(service: DatabaseService | undefined): string {
  if (service === undefined || service.state === "absent") return "Belum terpasang";
  if (service.state === "blocked") return "Tidak dapat dipasang";
  return `${serviceName(service)}${service.running ? "" : ", tidak berjalan"}`;
}

export function ServicePicker({
  engine,
  onEngine,
  services,
  manager,
  onInstalled,
}: {
  engine: ServiceEngine;
  onEngine: (engine: ServiceEngine) => void;
  services: DatabaseService[];
  /** Managers install a missing service here; others are told who can. */
  manager: boolean;
  /** A service was installed, or may have been: read `services` again. */
  onInstalled: () => void;
}) {
  const group = useId();
  const chosen = services.find((service) => service.engine === engine);
  const choices: [ServiceEngine, string, string][] = [
    ["postgres", "PostgreSQL", ""],
    ["mariadb", "MariaDB", "Untuk aplikasi MySQL. "],
  ];
  return (
    <>
      <fieldset className="db-choice">
        <legend>Jenis database</legend>
        {choices.map(([value, label, note]) => (
          <label key={value}>
            <input
              type="radio"
              name={group}
              checked={engine === value}
              onChange={() => onEngine(value)}
            />
            <span>
              {label}
              <small>
                {note}
                {serviceState(services.find((service) => service.engine === value))}
              </small>
            </span>
          </label>
        ))}
      </fieldset>
      {(chosen === undefined || chosen.state === "absent") &&
        (manager ? (
          <InstallService
            key={engine}
            engine={engine}
            unfinished={chosen?.problem ?? null}
            other={services.some((service) => service.engine !== engine && service.running)}
            onInstalled={onInstalled}
          />
        ) : (
          <AskManager engine={engine} onLook={onInstalled} />
        ))}
      {chosen?.state === "blocked" && (
        <div className="new-gap">
          <Notice status="warn" title={`${ENGINE_LABELS[engine]} tidak dapat dipasang di sini`}>
            {sentence(capital(chosen.problem))}
          </Notice>
        </div>
      )}
      {(chosen?.state === "ours" || chosen?.state === "existing") && !chosen.running && (
        <div className="new-gap">
          <Notice
            status="bad"
            title={`${serviceName(chosen)} tidak berjalan`}
            action={
              <button type="button" className="btn sm" onClick={onInstalled}>
                Periksa lagi
              </button>
            }
          >
            {manager
              ? "Database baru dapat dibuat setelah layanannya berjalan. Periksa di Kondisi server."
              : "Database baru dapat dibuat setelah layanannya berjalan. Sampaikan kepada pengelola server."}
          </Notice>
        </div>
      )}
    </>
  );
}

export const capital = (text: string | null) =>
  text && text.charAt(0).toUpperCase() + text.slice(1);

/** Members cannot install a service: it is of the whole server. */
function AskManager({ engine, onLook }: { engine: ServiceEngine; onLook: () => void }) {
  const name = ENGINE_LABELS[engine];
  useOnReturn(true, onLook);
  return (
    <div className="new-gap">
      <Notice
        status="warn"
        title={`${name} belum terpasang di server`}
        action={
          <button type="button" className="btn sm" onClick={onLook}>
            Periksa lagi
          </button>
        }
      >
        Hanya pengelola server yang dapat memasangnya. Setelah terpasang, Anda dapat membuat
        database sendiri.
      </Notice>
    </div>
  );
}

export function InstallService({
  engine,
  unfinished,
  other,
  onInstalled,
}: {
  engine: ServiceEngine;
  /** Why an earlier installation did not end well. */
  unfinished: string | null;
  /** The other service runs already. */
  other: boolean;
  onInstalled: () => void;
}) {
  const name = ENGINE_LABELS[engine];
  const { data, error, reload } = useLive(getDatabaseOverview, null);
  const total = useOverview().data?.server?.memory.totalBytes;
  const { begin, jobs } = useJob();
  const [job, setJob] = useState<JobView | null>(null);
  const [consent, setConsent] = useState(false);
  const [starting, setStarting] = useState(false);
  const [problem, setProblem] = useState<{ unsure: boolean; text: ReactNode } | null>(null);

  // One that was started elsewhere, or whose answer was lost, is followed like one of our own.
  const running = jobs.find(({ type }) => type === "db-install");
  const same = running && [engine, name, null].includes(running.target) ? running : null;
  // biome-ignore lint/correctness/useExhaustiveDependencies: once for each job that is found
  useEffect(() => {
    if (same === null || same.id === job?.id) return;
    setProblem(null);
    setJob(same);
  }, [same?.id]);

  const estimate = data?.services.find((service) => service.engine === engine)?.estimate ?? null;
  const run = async () => {
    setStarting(true);
    setProblem(null);
    try {
      setJob(await begin(installDatabaseService(engine, consent)));
    } catch (failure) {
      setProblem({
        unsure: failure instanceof ActionProblem && failure.unsure,
        text: problemText(failure),
      });
      reload();
    }
    setStarting(false);
  };

  if (job?.status === "running")
    return (
      <section className="new-runtime" aria-label={`Pemasangan ${name}`}>
        <p className="new-installing" role="status">
          <strong>Memasang {name}</strong>
          <span className="dim">Biasanya selesai dalam beberapa menit.</span>
        </p>
        <JobLog
          key={job.id}
          job={job}
          onEnd={(done) => {
            setJob(done);
            reload();
            onInstalled();
          }}
        />
      </section>
    );

  const ended = job !== null && job.status !== "ok" ? jobEnd(job) : null;
  const failure = problem?.text ?? (ended && (ended.description ?? `${ended.state}.`)) ?? null;
  const megabytes = (count: number) => bytes(Math.max(count, 0) * 1024 ** 2);
  const [download, disk] = SIZES[engine];
  const blocked = running !== undefined || !estimate || (estimate.needsConsent && !consent);
  return (
    <div className="new-gap db-install">
      <Notice
        status={failure === null ? "warn" : "bad"}
        title={
          failure === null
            ? `${name} belum terpasang di server`
            : problem?.unsure
              ? `Belum pasti apakah ${name} sedang dipasang`
              : `${name} gagal dipasang`
        }
      >
        {failure ??
          (unfinished !== null
            ? sentence(capital(unfinished))
            : `Dipasang satu kali untuk seluruh server. Unduhannya ${download} MB dan memerlukan ruang disk ${disk} MB.`)}
      </Notice>
      {error !== null && !data && (
        <Notice
          status="bad"
          title="RAM server tidak dapat dibaca"
          action={
            <button type="button" className="btn sm" onClick={reload}>
              Coba lagi
            </button>
          }
        >
          {error}
        </Notice>
      )}
      {estimate && (
        <dl className="facts">
          <div>
            <dt>RAM tersedia sekarang</dt>
            <dd className="num">{megabytes(estimate.availableMb)}</dd>
          </div>
          <div>
            <dt>Perkiraan setelah dipasang</dt>
            <dd className="num">{megabytes(estimate.afterMb)}</dd>
          </div>
        </dl>
      )}
      {other && total !== undefined && total < SMALL_SERVER && (
        <p className="db-note">
          Dua layanan database sekaligus tidak disarankan di server dengan RAM {bytes(total)}.
        </p>
      )}
      {estimate?.needsConsent && (
        <label className="c db-consent">
          <input
            type="checkbox"
            checked={consent}
            onChange={(event) => setConsent(event.target.checked)}
          />
          <span>
            Tetap pasang walaupun RAM yang tersisa sedikit
            <small>Aplikasi dapat berhenti jika RAM server habis.</small>
          </span>
        </label>
      )}
      <div className="acts">
        <button
          type="button"
          className="btn"
          aria-disabled={starting || blocked}
          onClick={() => starting || blocked || void run()}
        >
          {starting && <Spinner />}
          {failure === null ? `Pasang ${name}` : "Coba lagi"}
        </button>
      </div>
    </div>
  );
}

// ---- Connection test --------------------------------------------------------------------------

type TestSteps = Extract<DatabaseTest, { steps: unknown }>;
type StepName = TestSteps["steps"][number]["step"];

const STEPS: [StepName, string][] = [
  ["address", "Alamat server dikenal"],
  ["port", "Port menjawab"],
  ["login", "Pengguna dan kata sandi diterima"],
  ["database", "Database ada"],
  ["create-table", "Boleh membuat tabel"],
];

/** What is only read does not have to allow this. */
const matters = (name: StepName, source: boolean) => !source || name !== "create-table";

/** Every step was done and went well. `source` = it is only copied from. */
export const testPassed = (result: DatabaseTest | null, source = false): boolean =>
  result !== null &&
  "steps" in result &&
  result.steps.some(({ step }) => step === "database" || !source) &&
  result.steps.every(({ step, ok }) => ok || !matters(step, source));

export function TestResultView({
  result,
  source = false,
}: {
  result: DatabaseTest;
  source?: boolean;
}) {
  if (!("steps" in result))
    return <Notice status="warn">Alat untuk menguji database ini belum terpasang.</Notice>;
  const { steps, server, encrypted } = result;
  const passed = testPassed(result, source);
  const facts = [
    server && serviceName(server),
    encrypted !== null && (encrypted ? "sambungan terenkripsi" : "sambungan tidak terenkripsi"),
  ].filter(Boolean);
  return (
    <div className="db-test" role={passed ? "status" : "alert"}>
      <p>
        <strong>{passed ? "Koneksi berhasil" : "Koneksi gagal"}</strong>
        {facts.length > 0 && <span className="dim"> {facts.join(", ")}</span>}
      </p>
      <ul>
        {STEPS.filter(([name]) => matters(name, source)).map(([name, label]) => {
          const step = steps.find((item) => item.step === name);
          return (
            <li key={name}>
              <Tick status={step === undefined ? "off" : step.ok ? "ok" : "bad"} />
              <div>
                <span className={step === undefined ? "dim" : undefined}>
                  <span className="sr-only">
                    {step === undefined ? "Belum diperiksa: " : step.ok ? "Berhasil: " : "Gagal: "}
                  </span>
                  {label}
                </span>
                {step?.problem && <p className="db-problem">{sentence(step.problem)}</p>}
              </div>
              {step && <span className="dim num sm-t">{Math.round(step.ms)} ms</span>}
            </li>
          );
        })}
      </ul>
    </div>
  );
}

export type TestTarget = { id: string } | { connection: ConnectionInput };

const inLine = createQueue();

/**
 * One connection test at a time, also across the parts of a page. A missing client tool is installed first, as a job on
 * the server, and then the test runs again. `run` tells whether every step went well; an answer after `reset`, a newer
 * test, or leaving is ignored. `busy` = another test kept the server from starting this one: the connection is untested.
 */
export function useDatabaseTest(source = false) {
  const { begin } = useJob();
  const [result, setResult] = useState<DatabaseTest | null>(null);
  const [testing, setTesting] = useState(false);
  const [installing, setInstalling] = useState(false);
  const [error, setError] = useState<ReactNode>(null);
  const [busy, setBusy] = useState(false);
  const turn = useRef(0);
  /** Lets go of the place in line of a test whose answer is not wanted any more. */
  const leave = useRef(() => {});
  const nextTurn = useCallback(() => {
    turn.current += 1;
    leave.current();
    return turn.current;
  }, []);
  useEffect(() => () => void nextTurn(), [nextTurn]);

  const install = useCallback(
    (tool: DatabaseTool) =>
      new Promise<void>((resolve, reject) => {
        begin(installDatabaseTool(tool), (job) => {
          if (job.status === "ok") resolve();
          else reject(new Error(`Alat database gagal dipasang. ${sentence(job.error)}`));
          return job.status === "ok";
        }).catch(reject);
      }),
    [begin],
  );

  const run = useCallback(
    async (target: TestTarget): Promise<boolean> => {
      const mine = nextTurn();
      const wanted = () => mine === turn.current;
      const left = new Promise<void>((resolve) => {
        leave.current = resolve;
      });
      const ask = () =>
        whenFree(
          () => ("id" in target ? testDatabase(target.id) : testNewDatabase(target.connection)),
          wanted,
        );
      setTesting(true);
      setResult(null);
      setError(null);
      setBusy(false);
      try {
        const work = async () => {
          if (!wanted()) return;
          const first = await ask();
          if (!("missing" in first) || !wanted()) return first;
          setInstalling(true);
          await install(first.missing);
          if (!wanted()) return;
          setInstalling(false);
          return ask();
        };
        const answer = await Promise.race([inLine(work, left), left]);
        if (!answer || !wanted()) return false;
        setResult(answer);
        return testPassed(answer, source);
      } catch (failure) {
        if (wanted()) {
          setError(problemText(failure));
          setBusy(isTestBusy(failure));
        }
        return false;
      } finally {
        if (wanted()) {
          setTesting(false);
          setInstalling(false);
        }
      }
    },
    [install, nextTurn, source],
  );

  const reset = useCallback(() => {
    nextTurn();
    setResult(null);
    setError(null);
    setBusy(false);
    setTesting(false);
    setInstalling(false);
  }, [nextTurn]);
  return { result, testing, installing, error, busy, run, reset };
}

/** The address of an existing database, typed and tested. A test counts only for what is filled in now. */
export function useTestedConnection(
  engine: DatabaseEngine,
  engines?: DatabaseEngine[],
  /** It is only copied from, so it does not have to allow a new table. */
  source = false,
) {
  const [draft, setDraft] = useState(() => emptyConnection(engine));
  const [problem, setProblem] = useState<string | null>(null);
  const [passed, setPassed] = useState(false);
  const { reset, run, ...test } = useDatabaseTest(source);
  const change = (next: ConnectionDraft) => {
    setDraft(next);
    // The answer was about another address.
    setProblem(null);
    setPassed(false);
    reset();
  };
  return {
    ...test,
    draft,
    engines,
    source,
    problem,
    passed,
    failed: test.error !== null || (test.result !== null && !passed),
    change,
    clear: () => change(emptyConnection(engine)),
    test: async () => {
      const found = connectionProblem(draft, engines);
      setProblem(found);
      if (found === null) setPassed(await run({ connection: connectionBody(draft) }));
    },
  };
}

export function TestedConnection({
  form,
  disabled,
  hint,
  problem = null,
  children,
}: {
  form: ReturnType<typeof useTestedConnection>;
  disabled: boolean;
  /** Said beside the button until there is an answer. */
  hint: string;
  problem?: string | null;
  /** Between the address and the test. */
  children?: ReactNode;
}) {
  const { draft, engines, testing, installing, passed, failed, error, result } = form;
  const wrong = form.problem ?? error ?? problem;
  return (
    <>
      <ConnectionFields
        value={draft}
        {...(engines && { engines })}
        disabled={testing || disabled}
        onChange={form.change}
      />
      {children}
      <div className="acts db-try">
        <button
          type="button"
          className="btn"
          aria-disabled={testing}
          onClick={() => testing || void form.test()}
        >
          {testing && <Spinner />}
          Tes koneksi
        </button>
        <span className="dim" role="status">
          {installing
            ? "Memasang alat database di server…"
            : testing
              ? "Menguji koneksi…"
              : !passed && !failed && hint}
        </span>
      </div>
      {wrong && (
        <p className="err" role="alert">
          {wrong}
        </p>
      )}
      {result && <TestResultView result={result} source={form.source} />}
    </>
  );
}
