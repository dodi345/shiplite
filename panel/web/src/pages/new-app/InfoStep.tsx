import { type FormEvent, useEffect, useMemo, useRef, useState } from "react";
import { Link } from "react-router";
import { checkManifest, errorText, getDns, getRuntimes, type Inspection } from "../../api";
import { langLabel } from "../../format";
import { autoOption, type DomainDns } from "../../lib/dns-words";
import { memoryWarning, placeWarnings, versionUnchosen } from "../../lib/inspection";
import {
  type AppForm,
  buildManifest,
  cleanDomain,
  dailyBackup,
  defaultsFor,
  defaultVersion,
  domainProblem,
  domainsOf,
  formFrom,
  manifestText,
  nameProblem,
  needsRuntime,
  PORT_HINT,
  problemsByField,
  repoFiles,
  suggestName,
  versionsOf,
} from "../../lib/manifest";
import { pathsFrom } from "../../lib/repo-apps";
import { useOverview } from "../../overview";
import { Card, Field, LangMark, Notice, Spinner } from "../../ui/controls";
import { useJob } from "../../ui/jobs";
import type { Language } from "../../ui/logos";
import { useLive } from "../app/use-live";
import { useOnReturn } from "../app/use-return";
import { useServerAddress } from "../domains/use-server-address";
import {
  AdvancedSettings,
  type Inputs,
  Setting,
  settingsFor,
  type TextKey,
  toInputs,
  words,
} from "./AdvancedSettings";
import { BuildValues, type Neighbour } from "./BuildValues";
import { DomainModeChoice, ManualNote } from "./DomainMode";
import { chosenMode } from "./dns-choice";
import { setupPath } from "./draft";
import { type FieldKey, fieldProps, PLAIN, Problem, type Problems } from "./fields";
import { TopHints } from "./Hints";
import { type Install, RuntimeNeeded } from "./RuntimeNeeded";

const LANGUAGES: [Language, string][] = [
  ["node", "Node"],
  ["php", "PHP"],
  ["python", "Python"],
  ["go", "Go"],
  ["rust", "Rust"],
  ["bun", "Bun"],
  ["static", "Situs statis"],
  ["other", "Program lain"],
];

/** Warnings about the repository itself; the others are about the proposal for the recognised language. */
const ABOUT_REPO = ["workflow-other", "setup-file-unusual", "tree-truncated"];

/** Urutan isian di halaman: yang salah paling atas mendapat fokus. */
const ORDER: FieldKey[] = [
  "name",
  "domain",
  "paths",
  "buildEnv",
  "version",
  "build",
  "package",
  "start",
  "health",
  "release",
  "memory",
  "port",
  "shared",
  "directory",
];

/** Shown also when the file in the repository decides. */
const SEEN = ["name", "domain", "port"];

const present = (problems: Partial<Record<FieldKey, string | null>>): Problems =>
  Object.fromEntries(Object.entries(problems).filter(([, text]) => text !== null));

/**
 * Langkah 1, juga untuk aplikasi dari repositori: `inspection` = what the engine recognised there. `registered` = nama aplikasi yang sudah terdaftar: namanya dan port yang dipesan (`reserved`) tetap, dan
 * `onDone` hanya memperbarui deploy.json. `onDone` menerima isian yang sudah lolos pemeriksaan server.
 * `dns` = the modes stored for the domains in the form.
 */
export function InfoStep({
  registered,
  reserved,
  form: initial,
  dns: initialDns,
  inspection = null,
  preset = null,
  neighbours = [],
  busy,
  onDone,
}: {
  registered: string | null;
  reserved: number | null;
  form: AppForm | null;
  dns: DomainDns[];
  inspection?: Inspection | null;
  /** Chosen for this app when several were found in the repository. */
  preset?: { domain: string; paths: string[] } | null;
  neighbours?: Neighbour[];
  busy: boolean;
  onDone: (form: AppForm, dns: DomainDns[]) => void;
}) {
  const found = useMemo(() => (inspection ? formFrom(inspection) : null), [inspection]);
  /** A deploy.json in the repository decides everything, also if a draft of before is still here. */
  const locked = found?.locked === true;
  const kept = locked ? null : initial;
  const [language, setLanguage] = useState<Language>(kept?.language ?? found?.language ?? "node");
  /** null = follow the proposal. */
  const [typedName, setName] = useState<string | null>(registered);
  const [domain, setDomain] = useState(kept?.domain ?? (found?.domain || preset?.domain || ""));
  /** A domain that is not in it follows its stored mode, or the proposal. */
  const [picked, setPicked] = useState<DomainDns[]>([]);
  /** Yang diubah pengguna, per bahasa: berpindah bahasa dan kembali lagi tidak menghilangkan ketikan. */
  const [edits, setEdits] = useState<Partial<Record<Language, Partial<Inputs>>>>(
    kept ? { [kept.language]: toInputs(kept) } : {},
  );
  const [choosing, setChoosing] = useState(found === null || language === "other");
  const [advanced, setAdvanced] = useState(false);
  const [attempted, setAttempted] = useState(false);
  const [checking, setChecking] = useState(false);
  const [refused, setRefused] = useState<ReturnType<typeof problemsByField>>({
    fields: {},
    other: [],
  });
  /** Isian yang harus mendapat fokus setelah ditampilkan; objek baru = fokus lagi. */
  const [focus, setFocus] = useState<{ field: string } | null>(null);
  const [installs, setInstalls] = useState<Record<string, Install>>({});
  const element = useRef<HTMLFormElement>(null);
  const sending = useRef(false);
  const alive = useRef(false);

  const { data: overview } = useOverview();
  const { jobs } = useJob();
  const { data: runtimes, reload: reloadRuntimes } = useLive(getRuntimes, null);
  const { data: dns, error: dnsError, reload: reloadDns } = useLive(getDns, null);
  const ip = useServerAddress(dns, dnsError);
  const site = cleanDomain(domain);
  const domains = locked && found ? domainsOf(found) : site === "" ? [] : [site];
  const modes = domains.map((domain) => {
    const option = dns === null && dnsError === null ? null : autoOption(domain, dns);
    return { domain, option, mode: chosenMode(domain, picked, initialDns, option) };
  });
  // Back from the Cloudflare page in another tab: ask again.
  const autoOff = modes.some(({ option }) => option?.state === "off");
  useOnReturn(autoOff, reloadDns);
  // Pekerjaan yang selesai, dari halaman mana pun, dapat mengubah runtime yang terpasang.
  const job = jobs.map(({ id }) => id).join();
  const before = useRef(job);
  useEffect(() => {
    if (before.current === job) return;
    before.current = job;
    reloadRuntimes();
  }, [job, reloadRuntimes]);

  useEffect(() => {
    alive.current = true;
    return () => {
      alive.current = false;
    };
  }, []);
  useEffect(() => {
    if (focus === null) return;
    const target = element.current?.elements.namedItem(focus.field);
    if (target instanceof HTMLElement) target.focus();
  }, [focus]);

  /** What the inputs of a language start with: the earlier draft, the repository, or the usual project. */
  const startOf = (lang: Language) =>
    [kept, found].find((form) => form?.language === lang) ?? defaultsFor(lang);
  const start = startOf(language);
  const { type } = start;
  const versionFor = (lang: Language) =>
    edits[lang]?.version ??
    (startOf(lang) === defaultsFor(lang) ? defaultVersion(lang, runtimes) : startOf(lang).version);

  const apps = overview?.apps ?? [];
  const others = registered === null ? apps : [];
  const name =
    typedName ??
    (found === null || locked
      ? (found?.name ?? "")
      : suggestName(
          (inspection?.place?.name || inspection?.repo.fullName) ?? "",
          others.map((app) => app.name),
        ));
  const suggested = useSuggestedPort(found !== null && !locked, name);
  const inputs: Inputs = {
    ...toInputs(start),
    ...(suggested !== null && type !== "static" && { port: String(suggested) }),
    ...(!kept && !locked && preset && { paths: preset.paths.join(" ") }),
    ...edits[language],
    version: versionFor(language),
  };
  const change = (values: Partial<Inputs>) =>
    setEdits({ ...edits, [language]: { ...edits[language], ...values } });

  const placed = inspection
    ? placeWarnings(inspection.warnings).filter(({ code, field }) =>
        language === inspection.language
          ? field !== "env" && !(code === "start-needed" && inputs.start.trim() !== "")
          : ABOUT_REPO.includes(code),
      )
    : [];
  /** No server version fits the repository: the proposal does not count until the user picked a version. */
  const unchosen = versionUnchosen(placed, {
    locked,
    chosen: edits[language]?.version !== undefined,
  });
  /** Part of a shared domain: shown at the domain, whatever becomes of it. */
  const isPart =
    !locked && type !== "static" && Boolean(preset?.paths.length || kept?.paths.length);
  /** Settings that cannot stay folded: empty but required, or with something to do about them. */
  const needed: ReadonlySet<TextKey> = new Set(
    settingsFor(type, language).filter((field) => {
      if (locked) return field === "port";
      if (field === "paths") return isPart;
      if (found !== null && field === "port") return true;
      if (language === "other") return ["build", "package", "start"].includes(field);
      if (field === "start" && start.start === "") return true;
      return placed.some((hint) => hint.action && hint.field === field);
    }),
  );
  const memoryNote = memoryWarning(
    { name: name.trim(), memory: inputs.memory.trim() },
    apps,
    overview?.server?.memory.totalBytes ?? 0,
  );

  const existing = others.find((app) => app.name === name.trim());
  const port = inputs.port.trim();
  /** Yang diketahui salah tanpa bertanya ke server. */
  const wrong = present({
    name: nameProblem(
      name.trim(),
      others.map((app) => app.name),
    ),
    domain: domainProblem(domain, type),
    version: unchosen ? "Pilih versi PHP untuk melanjutkan." : null,
    port: type !== "static" && !/^\d*$/.test(port) ? PORT_HINT : null,
  });
  // Mengetik nama langsung ditanggapi; isian lain setelah tombolnya dipilih.
  const early = name.trim().length >= 2 ? present({ name: wrong.name ?? null }) : {};
  const problems = { ...refused.fields, ...(attempted ? wrong : early) };

  const typed: AppForm = {
    type,
    language,
    base: start.base,
    locked: false,
    name: name.trim(),
    domain: site,
    version: inputs.version.trim(),
    build: inputs.build.trim(),
    package: words(inputs.package),
    start: inputs.start.trim(),
    // A suggested port nobody changed is chosen again by the server: another app may have taken it meanwhile.
    port:
      type === "static" || port === "" || edits[language]?.port === undefined ? null : Number(port),
    health: inputs.health.trim(),
    memory: inputs.memory.trim(),
    shared: words(inputs.shared),
    backup: inputs.backup,
    release: inputs.release.trim(),
    directory: inputs.directory.trim(),
    buildEnv: inputs.buildEnv,
    paths: type === "static" ? [] : pathsFrom(inputs.paths),
  };

  // Nothing is offered to be installed before the version is chosen.
  const lang = needsRuntime(type) && !unchosen ? { lang: type, version: inputs.version } : null;
  const id = lang ? `${lang.lang} ${lang.version}` : "";
  /** Runtime yang ditolak pemeriksaan server, jika daftar runtime tidak dapat dimuat. */
  const [absent, setAbsent] = useState<string | null>(null);
  const missing =
    lang !== null &&
    (runtimes
      ? !runtimes.installed.some((r) => r.lang === lang.lang && r.version === lang.version)
      : absent === id);

  const clear = (field: FieldKey) => {
    const { [field]: _, ...fields } = refused.fields;
    setRefused({ fields, other: [] });
  };
  /** Tampilkan yang paling atas, juga jika berada di dalam Pengaturan lanjutan. */
  const show = (fields: Problems) => {
    const first = ORDER.find((field) => fields[field] !== undefined);
    if (first === undefined) return;
    if (!["name", "domain", "buildEnv"].includes(first) && !needed.has(first as TextKey))
      setAdvanced(true);
    setFocus({ field: first });
  };

  // Without the state of Cloudflare the mode would be a guess.
  const waiting = checking || busy || modes.some(({ option }) => option === null);

  const submit = async (event: FormEvent) => {
    event.preventDefault();
    if (sending.current || waiting || missing) return;
    setAttempted(true);
    setRefused({ fields: {}, other: [] });
    if (Object.keys(wrong).length > 0) return show(wrong);
    // From now on the server may know this name. A suggestion that moves on would make a second app.
    if (!locked) setName(name.trim());
    const form = locked && found ? found : typed;
    sending.current = true;
    setChecking(true);
    try {
      const answer = await checkManifest(buildManifest(form));
      if (!alive.current) return;
      const { fields, other } = problemsByField(answer.problems, form);
      if (answer.problems.length > 0) {
        // Inputs that are not on the page cannot show their problem.
        const hidden = locked ? Object.entries(fields).filter(([key]) => !SEEN.includes(key)) : [];
        setRefused({ fields, other: [...other, ...hidden.map(([, text]) => text)] });
        show(fields);
      } else if (answer.runtime && !answer.runtime.installed) {
        setAbsent(id);
        reloadRuntimes();
      } else
        onDone(
          { ...form, port: type === "static" ? null : answer.port },
          modes.map(({ domain, mode }) => ({ domain, mode })),
        );
    } catch (error) {
      if (alive.current) setRefused({ fields: {}, other: [errorText(error)] });
    } finally {
      sending.current = false;
      if (alive.current) setChecking(false);
    }
  };

  const service = type !== "static";
  const file = repoFiles(name, inspection?.place?.separate).manifest;
  const buildNames =
    inspection && language === inspection.language
      ? inspection.envNames.flatMap(({ name, buildTime }) => (buildTime ? [name] : []))
      : [];
  const versions = runtimes && needsRuntime(type) ? versionsOf(language, runtimes) : [];

  const settings = {
    type,
    language,
    inputs: unchosen ? { ...inputs, version: "" } : inputs,
    daily: dailyBackup(typed),
    problems,
    versions,
    reserved,
    hints: placed,
    locked,
    onChange: (values: Partial<Inputs>, field: FieldKey) => {
      change(values);
      clear(field);
    },
  };

  return (
    <form className="new-info" ref={element} onSubmit={submit} noValidate>
      <Card pad>
        {inspection && (
          <div className="new-found">
            <div className="id">
              <LangMark
                type={type}
                language={language}
                framework={language === inspection.language ? inspection.framework : null}
                big
              />
              <div>
                <strong className="n">
                  {language === inspection.language
                    ? inspection.framework === null && inspection.language === "other"
                      ? "Jenis aplikasi belum dikenali"
                      : inspection.reason
                    : LANGUAGES.find(([value]) => value === language)?.[1]}
                </strong>
                <span className="dim">
                  {inspection.repo.fullName}, branch {inspection.branch}
                </span>
              </div>
            </div>
            {!locked && !choosing && (
              <button type="button" className="btn sm" onClick={() => setChoosing(true)}>
                Ubah bahasa
              </button>
            )}
          </div>
        )}
        <TopHints items={placed.filter(({ field }) => field === null)} />
        {locked && (
          <p className="new-note">
            Repositori ini sudah memiliki {file}, dan berkas itu dipakai apa adanya. Untuk
            mengubahnya, sunting berkasnya di repositori.
          </p>
        )}
        {choosing && !locked && (
          <>
            <h2 id="new-lang" className={inspection ? "new-lang" : undefined}>
              Bahasa pemrograman
            </h2>
            <fieldset className="langs" aria-labelledby="new-lang">
              {LANGUAGES.map(([value, label]) => (
                <label key={value}>
                  <input
                    type="radio"
                    name="type"
                    checked={language === value}
                    onChange={() => {
                      setLanguage(value);
                      setRefused({ fields: {}, other: [] });
                    }}
                  />
                  <LangMark type={defaultsFor(value).type} language={value} />
                  {needsRuntime(defaultsFor(value).type) ? `${label} ${versionFor(value)}` : label}
                </label>
              ))}
            </fieldset>
          </>
        )}
        {missing && lang && (
          <RuntimeNeeded
            key={id}
            lang={lang.lang}
            version={lang.version}
            install={installs[id] ?? null}
            onInstall={(install) => setInstalls((old) => ({ ...old, [id]: install }))}
            onInstalled={() => {
              setAbsent(null);
              reloadRuntimes();
            }}
            onLook={reloadRuntimes}
          />
        )}

        <Field
          label="Nama aplikasi"
          hint={
            locked
              ? undefined
              : registered === null
                ? "Gunakan huruf kecil, angka, dan tanda hubung."
                : "Sudah terdaftar di server, jadi namanya tidak dapat diubah."
          }
        >
          <input
            {...PLAIN}
            {...fieldProps("name", problems)}
            value={name}
            readOnly={registered !== null || locked}
            placeholder="toko-online"
            onChange={(event) => {
              setName(event.target.value);
              clear("name");
            }}
          />
        </Field>
        <Problem field="name" problems={problems}>
          {existing && (
            <>
              {" "}
              <Link to={existing.current ? `/apps/${existing.name}` : setupPath(existing.name)}>
                {existing.current ? "Buka aplikasinya" : "Lanjutkan penyiapannya"}
              </Link>
            </>
          )}
        </Problem>
        <Field
          label="Domain"
          hint={
            locked
              ? undefined
              : service
                ? "Opsional. Tanpa domain, aplikasi tetap berjalan tetapi belum dapat dibuka dari internet. Domain dapat ditambahkan kemudian di berkas deployment."
                : "Alamat tempat situs ini dibuka."
          }
        >
          <input
            {...PLAIN}
            {...fieldProps("domain", problems)}
            value={locked ? domains.join(", ") : domain}
            readOnly={locked}
            inputMode="url"
            placeholder="toko.example.com"
            onChange={(event) => {
              setDomain(event.target.value);
              clear("domain");
            }}
          />
        </Field>
        <Problem field="domain" problems={problems} />
        {wrong.domain === undefined &&
          modes.map(({ domain, option, mode }) => (
            <DomainModeChoice
              key={locked ? domain : "typed"}
              domain={domain}
              several={modes.length > 1}
              option={option}
              mode={mode}
              ip={ip}
              onChange={(mode) =>
                setPicked([...picked.filter((dns) => dns.domain !== domain), { domain, mode }])
              }
            />
          ))}
        {modes.length > 1 && modes.some(({ option }) => option !== null) && <ManualNote ip={ip} />}

        {isPart && <Setting {...settings} field="paths" />}
        {!locked && (
          <BuildValues
            names={buildNames}
            values={inputs.buildEnv}
            problems={problems}
            neighbours={neighbours}
            onChange={(buildEnv) => settings.onChange({ buildEnv }, "buildEnv")}
          />
        )}
        {settingsFor(type, language)
          .filter((field) => needed.has(field) && field !== "paths")
          .map((field) => (
            <Setting key={field} {...settings} field={field} />
          ))}
        {locked && found ? (
          <details>
            <summary>Lihat isi {file}</summary>
            <pre className="log-wrap new-file">{manifestText(found)}</pre>
          </details>
        ) : (
          <AdvancedSettings {...settings} without={needed} open={advanced} onOpen={setAdvanced} />
        )}
        {service && memoryNote !== null && (
          <p className="new-hint" role="status">
            {memoryNote}
          </p>
        )}
      </Card>
      {refused.other.length > 0 && (
        <div className="new-gap">
          <Notice
            status="bad"
            title={
              registered === null ? "Aplikasi belum dapat dibuat" : "Perubahan belum dapat disimpan"
            }
          >
            {refused.other.join("\n")}
          </Notice>
        </div>
      )}
      <div className="acts new-end">
        {missing && (
          <p className="dim">Pasang {langLabel({ type, runtime: lang })} untuk melanjutkan.</p>
        )}
        {registered === null && (
          <Link className="btn" to="/apps/new">
            Kembali
          </Link>
        )}
        <button type="submit" className="btn go" disabled={missing} aria-disabled={waiting}>
          {waiting && <Spinner />}
          {registered === null ? "Buat aplikasi" : "Simpan dan lanjutkan"}
        </button>
      </div>
    </form>
  );
}

/** The port the server would reserve for this app, asked once. null = unknown or not wanted. */
function useSuggestedPort(wanted: boolean, name: string): number | null {
  const [port, setPort] = useState<number | null>(null);
  const first = useRef(name);
  useEffect(() => {
    if (!wanted) return;
    let alive = true;
    // Only the port of the answer is used; the rest of the file does not exist yet.
    checkManifest({ name: first.current, type: "node" }).then(
      (answer) => alive && setPort(answer.port),
      () => {},
    );
    return () => {
      alive = false;
    };
  }, [wanted]);
  return port;
}
