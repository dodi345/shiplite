import { type FormEvent, useEffect, useRef, useState } from "react";
import { Link } from "react-router";
import { type AppType, checkManifest, errorText, getDns, getDoors, getRuntimes } from "../../api";
import { langLabel } from "../../format";
import {
  type AppForm,
  buildManifest,
  cleanDomain,
  defaultsFor,
  defaultVersion,
  dnsNote,
  domainProblem,
  nameProblem,
  needsRuntime,
  PORT_HINT,
  problemsByField,
  versionsOf,
} from "../../lib/manifest";
import { useOverview } from "../../overview";
import { Card, Field, LangMark, Notice, Spinner } from "../../ui/controls";
import { useJob } from "../../ui/jobs";
import { useLive } from "../app/use-live";
import { AdvancedSettings, type Inputs, toInputs, words } from "./AdvancedSettings";
import { setupPath } from "./draft";
import { type FieldKey, fieldProps, PLAIN, Problem, type Problems } from "./fields";
import { type Install, RuntimeNeeded } from "./RuntimeNeeded";

const LANGUAGES: [AppType, string][] = [
  ["node", "Node"],
  ["php", "PHP"],
  ["python", "Python"],
  ["binary", "Go"],
  ["static", "Situs statis"],
];

/** Urutan isian di halaman: yang salah paling atas mendapat fokus. */
const ORDER: FieldKey[] = [
  "name",
  "domain",
  "version",
  "build",
  "package",
  "start",
  "health",
  "release",
  "memory",
  "port",
  "shared",
];

const present = (problems: Partial<Record<FieldKey, string | null>>): Problems =>
  Object.fromEntries(Object.entries(problems).filter(([, text]) => text !== null));

/**
 * Langkah 1. `registered` = nama aplikasi yang sudah terdaftar: namanya dan port yang dipesan (`reserved`) tetap, dan
 * `onDone` hanya memperbarui deploy.json. `onDone` menerima isian yang sudah lolos pemeriksaan server.
 */
export function InfoStep({
  registered,
  reserved,
  form: initial,
  busy,
  onDone,
}: {
  registered: string | null;
  reserved: number | null;
  form: AppForm | null;
  busy: boolean;
  onDone: (form: AppForm) => void;
}) {
  const [type, setType] = useState<AppType>(initial?.type ?? "node");
  const [name, setName] = useState(registered ?? "");
  const [domain, setDomain] = useState(initial?.domain ?? "");
  /** Yang diubah pengguna, per bahasa: berpindah bahasa dan kembali lagi tidak menghilangkan ketikan. */
  const [edits, setEdits] = useState<Partial<Record<AppType, Partial<Inputs>>>>(
    initial ? { [initial.type]: toInputs(initial) } : {},
  );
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
  const { running } = useJob();
  const { data: runtimes, reload: reloadRuntimes } = useLive(getRuntimes, null);
  const { data: dns, reload: reloadDns } = useLive(getDns, null);
  const { data: doors } = useLive(getDoors, null);
  const note = dnsNote(cleanDomain(domain), dns, doors?.ip ?? null);
  // Kembali dari halaman Domain atau Cloudflare: periksa lagi.
  const outsideDns = note?.kind === "refused";
  useEffect(() => {
    if (!outsideDns) return;
    window.addEventListener("focus", reloadDns);
    return () => window.removeEventListener("focus", reloadDns);
  }, [outsideDns, reloadDns]);
  // Pekerjaan yang selesai, dari halaman mana pun, dapat mengubah runtime yang terpasang.
  const job = running?.id ?? null;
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

  const inputs: Inputs = {
    ...toInputs(defaultsFor(type)),
    version: defaultVersion(type, runtimes),
    ...edits[type],
  };
  const versionFor = (lang: AppType) => edits[lang]?.version ?? defaultVersion(lang, runtimes);
  const change = (values: Partial<Inputs>) =>
    setEdits({ ...edits, [type]: { ...edits[type], ...values } });

  const apps = registered === null ? (overview?.apps ?? []) : [];
  const existing = apps.find((app) => app.name === name.trim());
  const port = inputs.port.trim();
  /** Yang diketahui salah tanpa bertanya ke server. */
  const wrong = present({
    name: nameProblem(
      name.trim(),
      apps.map((app) => app.name),
    ),
    domain: domainProblem(domain, type),
    port: type !== "static" && !/^\d*$/.test(port) ? PORT_HINT : null,
  });
  // Mengetik nama langsung ditanggapi; isian lain setelah tombolnya dipilih.
  const early = name.trim().length >= 2 ? present({ name: wrong.name ?? null }) : {};
  const problems = { ...refused.fields, ...(attempted ? wrong : early) };

  const lang = needsRuntime(type) ? { lang: type, version: inputs.version } : null;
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
    if (first !== "name" && first !== "domain") setAdvanced(true);
    setFocus({ field: first });
  };

  const submit = async (event: FormEvent) => {
    event.preventDefault();
    if (sending.current || busy || missing) return;
    setAttempted(true);
    setRefused({ fields: {}, other: [] });
    if (Object.keys(wrong).length > 0) return show(wrong);
    const form: AppForm = {
      type,
      name: name.trim(),
      domain: cleanDomain(domain),
      version: inputs.version.trim(),
      build: inputs.build.trim(),
      package: words(inputs.package),
      start: inputs.start.trim(),
      port: type === "static" || port === "" ? null : Number(port),
      health: inputs.health.trim(),
      memory: inputs.memory.trim(),
      shared: words(inputs.shared),
      backup: inputs.backup,
      release: inputs.release.trim(),
    };
    sending.current = true;
    setChecking(true);
    try {
      const answer = await checkManifest(buildManifest(form));
      if (!alive.current) return;
      const found = problemsByField(answer.problems, type);
      if (answer.problems.length > 0) {
        setRefused(found);
        show(found.fields);
      } else if (answer.runtime && !answer.runtime.installed) {
        setAbsent(id);
        reloadRuntimes();
      } else onDone({ ...form, port: type === "static" ? null : answer.port });
    } catch (error) {
      if (alive.current) setRefused({ fields: {}, other: [errorText(error)] });
    } finally {
      sending.current = false;
      if (alive.current) setChecking(false);
    }
  };

  const service = type !== "static";
  const versions = runtimes && lang ? versionsOf(type, runtimes) : [];
  const waiting = checking || busy;

  return (
    <form ref={element} onSubmit={submit} noValidate>
      <Card pad>
        <h2 id="new-lang">Bahasa pemrograman</h2>
        <fieldset className="langs" aria-labelledby="new-lang">
          {LANGUAGES.map(([value, label]) => (
            <label key={value}>
              <input
                type="radio"
                name="type"
                checked={type === value}
                onChange={() => {
                  setType(value);
                  setRefused({ fields: {}, other: [] });
                }}
              />
              <LangMark type={value} />
              {needsRuntime(value) ? `${label} ${versionFor(value)}` : label}
            </label>
          ))}
        </fieldset>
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
          />
        )}

        <Field
          label="Nama aplikasi"
          hint={
            registered === null
              ? "Gunakan huruf kecil, angka, dan tanda hubung."
              : "Sudah terdaftar di server, jadi namanya tidak dapat diubah."
          }
        >
          <input
            {...PLAIN}
            {...fieldProps("name", problems)}
            value={name}
            readOnly={registered !== null}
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
            service
              ? "Opsional. Tanpa domain, aplikasi tetap berjalan tetapi belum dapat dibuka dari internet. Domain dapat ditambahkan kemudian di deploy.json."
              : "Alamat tempat situs ini dibuka."
          }
        >
          <input
            {...PLAIN}
            {...fieldProps("domain", problems)}
            value={domain}
            inputMode="url"
            placeholder="toko.example.com"
            onChange={(event) => {
              setDomain(event.target.value);
              clear("domain");
            }}
          />
        </Field>
        <Problem field="domain" problems={problems} />
        {wrong.domain === undefined && note && <DomainNote note={note} />}

        <AdvancedSettings
          type={type}
          inputs={inputs}
          problems={problems}
          versions={versions}
          reserved={reserved}
          open={advanced}
          onOpen={setAdvanced}
          onChange={(values, field) => {
            change(values);
            clear(field);
          }}
        />
      </Card>
      {refused.other.length > 0 && (
        <div className="new-gap">
          <Notice
            status="bad"
            title={
              registered === null ? "Aplikasi belum dapat dibuat" : "Perubahan belum dapat disimpan"
            }
          >
            {refused.other.join(" ")}
          </Notice>
        </div>
      )}
      <div className="acts new-end">
        {registered === null && (
          <Link className="btn" to="/">
            Batal
          </Link>
        )}
        {missing && (
          <p className="dim">Pasang {langLabel({ type, runtime: lang })} untuk melanjutkan.</p>
        )}
        <button type="submit" className="btn go" disabled={missing} aria-disabled={waiting}>
          {waiting && <Spinner />}
          {registered === null ? "Buat aplikasi" : "Simpan dan lanjutkan"}
        </button>
      </div>
    </form>
  );
}

/** Aplikasi tetap dapat dibuat; yang ditolak adalah deployment-nya. Halaman Domain dibuka di tab baru: isian tetap ada. */
function DomainNote({ note }: { note: NonNullable<ReturnType<typeof dnsNote>> }) {
  if (note.kind === "refused")
    return (
      <div className="new-gap">
        <Notice
          status="warn"
          title="Deployment pertama akan ditolak untuk domain ini"
          action={
            <Link className="btn sm" to="/domains" target="_blank">
              Buka Domain<span className="sr-only"> (tab baru)</span>
            </Link>
          }
        >
          Domain ini belum ada di akun Cloudflare yang terhubung. Sebelum melakukan push, tambahkan
          domain ini ke Cloudflare dan ke izin token. Aplikasi dapat dibuat sekarang.
        </Notice>
      </div>
    );
  return (
    <p className="new-note">
      Catatan DNS untuk domain ini perlu dibuat sendiri di penyedia domain Anda: catatan A yang
      mengarah ke {note.ip === null ? "alamat IP server ini" : <code>{note.ip}</code>}.
    </p>
  );
}
