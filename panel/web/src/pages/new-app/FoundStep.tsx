import { type FormEvent, useState } from "react";
import { Link, useNavigate } from "react-router";
import type { AppInfo, FoundApp, Inspection } from "../../api";
import { bytes, limitBytes } from "../../format";
import { cleanDomain, domainProblem } from "../../lib/manifest";
import {
  type Candidate,
  memoryOf,
  pathsFrom,
  pathsProblem,
  type Sharing,
  sharingOf,
} from "../../lib/repo-apps";
import { joinWords } from "../../lib/runtime-rules";
import { useOverview } from "../../overview";
import { Card, Field, LangMark, Notice, Pill } from "../../ui/controls";
import { setupPath } from "./draft";
import { PLAIN } from "./fields";
import { type GroupItem, itemPath, startGroup } from "./group";

const ROLES = { frontend: "Frontend", backend: "Backend", library: "Pustaka" };
const placeOf = (folder: string) => (folder === "" ? "Folder utama" : `Folder ${folder}`);

/** The app on the server that answers the whole of its domain, which new ones can share. */
function presentMain(items: Candidate[]): AppInfo | null {
  const free = items.flatMap(({ app }) =>
    app && app.domains.length > 0 && !app.paths?.length ? [app] : [],
  );
  return free[0] ?? null;
}

/** After the repository, when it holds several apps: which of them to add, and at which address. */
export function FoundStep({ inspection, items }: { inspection: Inspection; items: Candidate[] }) {
  const { repo, more, servedBy } = inspection;
  const navigate = useNavigate();
  const { data: overview } = useOverview();
  const open = items.filter(({ app }) => app === null).map(({ found }) => found);
  const [ticked, setTicked] = useState(
    () => new Set(open.filter(({ role }) => role !== "library").map((found) => found.directory)),
  );
  /** null = not answered yet. */
  const [serves, setServes] = useState<boolean | null>(null);
  const [shared, setShared] = useState(true);
  const [domain, setDomain] = useState("");
  const [typed, setTyped] = useState<Record<string, string>>({});
  const [attempted, setAttempted] = useState(false);

  /** Only a question while both of them would be added. */
  const site =
    servedBy !== null && ticked.has("") && open.some(({ directory }) => directory === servedBy)
      ? servedBy
      : null;
  const chosen = open.filter(
    ({ directory }) => ticked.has(directory) && !(serves && directory === site),
  );
  const main = presentMain(items);
  const sharing = sharingOf(chosen, main !== null);
  const together = sharing !== null && shared;
  const address = main ? (main.domains[0] ?? "") : cleanDomain(domain);
  const parts = chosen.filter(({ directory }) => sharing?.parts.includes(directory));
  /** Without a suggestion only the first part can be the usual one; two backends never get the same. */
  const usual = parts.some(({ paths }) => paths.length > 0) ? undefined : parts[0];
  const textOf = (found: FoundApp) =>
    typed[found.directory] ?? (found === usual ? "/api" : found.paths.join(" "));
  const used = items.flatMap(({ app }) =>
    main && app?.domains.includes(address) ? (app.paths ?? []) : [],
  );
  const problemOf = (found: FoundApp) =>
    pathsProblem(pathsFrom(textOf(found)), [
      ...used,
      ...parts.filter((other) => other !== found).flatMap((other) => pathsFrom(textOf(other))),
    ]);
  const domainWrong = main
    ? null
    : address === ""
      ? "Tulis domain yang dipakai bersama."
      : domainProblem(domain, "node");
  const undecided = site !== null && serves === null;

  const submit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const form = event.currentTarget;
    setAttempted(true);
    // The page is drawn with its problems by then.
    requestAnimationFrame(() =>
      form.querySelector<HTMLElement>('[aria-invalid="true"], fieldset.unanswered input')?.focus(),
    );
    if (chosen.length === 0 || undecided) return;
    if (together && (domainWrong !== null || parts.some((found) => problemOf(found) !== null)))
      return;
    const taken = items.some(({ app }) => app !== null && app.repo?.separate !== true);
    const next = chosen.map((found): GroupItem => {
      const isPart = parts.includes(found);
      const isMain = found.directory === sharing?.main;
      return {
        folder: found.directory,
        name: found.name,
        domain: together && (isPart || isMain) ? address : "",
        paths: together && isPart ? pathsFrom(textOf(found)) : [],
        // One app keeps the usual files: the one in the root.
        separate: found.directory !== "" || taken,
        serves: found.directory === "" && serves ? site : null,
        app: null,
      };
    });
    // The backend first: then its address is known, and it answers while the frontend is built.
    next.sort((a, b) => Number(b.paths.length > 0) - Number(a.paths.length > 0));
    startGroup({ repo: repo.id, items: next });
    const [first] = next;
    if (first) navigate(itemPath(repo.id, first));
  };

  return (
    <form onSubmit={submit} noValidate>
      <Card
        title="Aplikasi yang ditemukan"
        text={`Pilih yang akan dijalankan dari ${repo.fullName}. Setiap aplikasi memiliki variabel, log, dan deployment sendiri.`}
        footer={<Memory chosen={chosen} />}
      >
        <ul className="list new-apps" aria-label="Aplikasi di repositori">
          {items.map(({ found, app }) => (
            <Row
              key={found.directory}
              found={found}
              app={app}
              checked={ticked.has(found.directory)}
              onChange={(checked) => {
                const next = new Set(ticked);
                if (checked) next.add(found.directory);
                else next.delete(found.directory);
                setTicked(next);
              }}
            />
          ))}
        </ul>
        {more.length > 0 && (
          <p className="pad new-more dim">
            Folder {joinWords(more)} juga berisi proyek, tetapi tidak diperiksa. Paling banyak enam
            folder diperiksa per repositori.
          </p>
        )}
      </Card>
      {site !== null && (
        <Card title={`Siapa yang menyajikan folder ${site}?`} pad>
          <Choices
            label={`Penyaji folder ${site}`}
            name="serves"
            value={serves}
            unanswered={attempted && undecided}
            onChange={setServes}
            options={[
              [
                false,
                "Shiplite, sebagai situs sendiri",
                "Dipasang sebagai aplikasi terpisah tanpa memakai RAM.",
              ],
              [
                true,
                "Aplikasi di folder utama",
                "Hasil build-nya dikirim bersama aplikasi itu, yang menyajikannya sendiri.",
              ],
            ]}
          />
          {attempted && undecided && <p className="err">Pilih salah satu untuk melanjutkan.</p>}
        </Card>
      )}
      {sharing !== null && (
        <Card title="Alamat" pad>
          <Choices
            label="Pembagian domain"
            name="shared"
            value={shared}
            onChange={setShared}
            options={[
              [
                true,
                "Satu domain (disarankan)",
                "Tanpa pengaturan CORS, dan sesi masuk berlaku untuk semuanya.",
              ],
              [
                false,
                "Domain sendiri-sendiri",
                "Diisi di langkah berikutnya. Backend harus mengizinkan alamat frontend (CORS).",
              ],
            ]}
          />
          {together && (
            <>
              <Field
                label="Domain"
                hint={main ? `Mengikuti ${main.name}, yang sudah memakai domain ini.` : undefined}
              >
                <input
                  {...PLAIN}
                  inputMode="url"
                  placeholder="toko.example.com"
                  value={main ? address : domain}
                  readOnly={main !== null}
                  aria-invalid={attempted && domainWrong !== null}
                  aria-describedby="found-domain"
                  onChange={(event) => setDomain(event.target.value)}
                />
              </Field>
              {attempted && domainWrong !== null && (
                <p className="err" id="found-domain">
                  {domainWrong}
                </p>
              )}
              {parts.map((found) => (
                <div key={found.directory}>
                  <Field
                    label={`Bagian untuk ${found.name}`}
                    hint="Alamat yang dijawab aplikasi ini. Pisahkan dengan spasi jika lebih dari satu."
                  >
                    <input
                      {...PLAIN}
                      value={textOf(found)}
                      aria-invalid={attempted && problemOf(found) !== null}
                      aria-describedby={`found-${found.name}`}
                      onChange={(event) =>
                        setTyped({ ...typed, [found.directory]: event.target.value })
                      }
                    />
                  </Field>
                  {problemOf(found) !== null && (attempted || typed[found.directory]) && (
                    <p className="err" id={`found-${found.name}`}>
                      {problemOf(found)}
                    </p>
                  )}
                </div>
              ))}
              <Preview
                domain={address || "toko.example.com"}
                main={main?.name ?? nameOf(chosen, sharing)}
                parts={parts.map((found) => ({
                  name: found.name,
                  paths: pathsFrom(textOf(found)),
                }))}
              />
            </>
          )}
        </Card>
      )}
      {overview && <Limits chosen={chosen} apps={overview.apps} total={overview.server} />}
      {attempted && chosen.length === 0 && (
        <div className="new-gap">
          <Notice status="bad">Pilih paling sedikit satu aplikasi.</Notice>
        </div>
      )}
      <div className="acts new-end">
        <Link className="btn" to="/apps/new">
          Pilih repositori lain
        </Link>
        <button type="submit" className="btn go" disabled={open.length === 0}>
          Lanjutkan
        </button>
      </div>
    </form>
  );
}

const nameOf = (chosen: FoundApp[], { main }: Sharing) =>
  chosen.find(({ directory }) => directory === main)?.name ?? "";

function Row({
  found,
  app,
  checked,
  onChange,
}: {
  found: FoundApp;
  app: AppInfo | null;
  checked: boolean;
  onChange: (checked: boolean) => void;
}) {
  const { directory, name, role, language, framework, manifest, reason } = found;
  const { memory } = manifest;
  const body = (
    <>
      <LangMark type={null} language={language} framework={framework} />
      <span className="new-app-name">
        <strong className="n">{app?.name ?? name}</strong>
        <span className="dim sm-t">
          {placeOf(directory)} · {reason}
        </span>
      </span>
    </>
  );
  return (
    <li>
      {app ? (
        <div className="new-app">{body}</div>
      ) : (
        <label className="new-app">
          <input
            type="checkbox"
            checked={checked}
            onChange={(event) => onChange(event.target.checked)}
          />
          {body}
        </label>
      )}
      {app ? (
        <span className="sm-t">
          <Link to={app.current ? `/apps/${app.name}` : setupPath(app.name)}>
            {app.current ? "Sudah ditambahkan" : "Lanjutkan penyiapan"}
          </Link>
        </span>
      ) : (
        <span className="new-app-facts">
          <Pill status="off">{ROLES[role]}</Pill>
          <span className="dim sm-t">
            {found.language === "other"
              ? "Bahasa atau isinya belum didukung"
              : role === "library"
                ? "Tidak dijalankan"
                : typeof memory === "string"
                  ? `Batas RAM ${bytes(limitBytes(memory))}`
                  : "Tanpa RAM"}
          </span>
        </span>
      )}
    </li>
  );
}

function Memory({ chosen }: { chosen: FoundApp[] }) {
  const sum = memoryOf(chosen);
  return (
    <span>
      {chosen.length} aplikasi dipilih
      {sum > 0 && `, dengan batas RAM ${bytes(sum)} seluruhnya`}.
    </span>
  );
}

/** Every limit is only a ceiling, so more than the RAM of the server is allowed, but worth knowing. */
function Limits({
  chosen,
  apps,
  total,
}: {
  chosen: FoundApp[];
  apps: AppInfo[];
  total: { memory: { totalBytes: number } } | null;
}) {
  const ram = total?.memory.totalBytes ?? 0;
  const mine = memoryOf(chosen);
  const sum = apps.reduce((all, app) => all + (limitBytes(app.memoryLimit) ?? 0), mine);
  if (ram <= 0 || mine === 0 || sum <= ram) return null;
  return (
    <div className="new-gap">
      <Notice status="warn" title="Batas RAM melebihi RAM server">
        Jumlah batas RAM semua aplikasi menjadi {bytes(sum)}, sedangkan RAM server {bytes(ram)}.
        Jika semuanya terpakai penuh, aplikasi dapat berhenti. Batasnya dapat dikecilkan di langkah
        berikutnya.
      </Notice>
    </div>
  );
}

/** Which address goes to which app. */
function Preview({
  domain,
  main,
  parts,
}: {
  domain: string;
  main: string;
  parts: { name: string; paths: string[] }[];
}) {
  return (
    <dl className="new-routes">
      {parts.flatMap(({ name, paths }) =>
        paths.map((path) => (
          <div key={`${name} ${path}`}>
            <dt>
              {domain}
              <strong>{path}</strong>
            </dt>
            <dd>{name}</dd>
          </div>
        )),
      )}
      <div>
        <dt>{domain}, selebihnya</dt>
        <dd>{main}</dd>
      </div>
    </dl>
  );
}

function Choices({
  label,
  name,
  value,
  options,
  unanswered = false,
  onChange,
}: {
  label: string;
  name: string;
  value: boolean | null;
  options: [boolean, string, string][];
  unanswered?: boolean;
  onChange: (value: boolean) => void;
}) {
  return (
    <fieldset className={`db-choice db-ways${unanswered ? " unanswered" : ""}`}>
      <legend className="sr-only">{label}</legend>
      {options.map(([key, title, text]) => (
        <label key={title}>
          <input type="radio" name={name} checked={value === key} onChange={() => onChange(key)} />
          <span>
            {title}
            <small>{text}</small>
          </span>
        </label>
      ))}
    </fieldset>
  );
}

/** An app that shares its repository, opened where its folder is not known: another browser, or a renamed app. */
export function FolderChoice({
  app,
  items,
  onChoose,
}: {
  app: string;
  items: FoundApp[];
  onChoose: (folder: string) => void;
}) {
  return (
    <Card
      title={`Folder mana yang berisi ${app}?`}
      text="Repositori ini memuat beberapa aplikasi, dan berkas deployment untuk aplikasi ini belum ada di sana."
    >
      <ul className="list new-apps" aria-label="Folder di repositori">
        {items.map((found) => (
          <li key={found.directory}>
            <div className="new-app">
              <LangMark type={null} language={found.language} framework={found.framework} />
              <span className="new-app-name">
                <strong className="n">{placeOf(found.directory)}</strong>
                <span className="dim sm-t">{found.reason}</span>
              </span>
            </div>
            <button type="button" className="btn sm" onClick={() => onChoose(found.directory)}>
              Pilih
            </button>
          </li>
        ))}
      </ul>
    </Card>
  );
}
