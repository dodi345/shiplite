import { type FormEvent, useCallback, useState } from "react";
import { Link } from "react-router";
import { getEnv, type Inspection, saveEnv } from "../../api";
import { placeWarnings } from "../../lib/inspection";
import type { AppForm } from "../../lib/manifest";
import { unsetBuildNames } from "../../lib/repo-apps";
import { Card, Field, Notice, Pill, Spinner } from "../../ui/controls";
import { useUnlock } from "../../ui/dialog";
import { problemText } from "../../ui/jobs";
import { Paste, useChange } from "../app/Env";
import { useLive } from "../app/use-live";
import { type Neighbour, Suggest } from "./BuildValues";
import { DatabaseLines } from "./DatabaseLines";
import { putBack, type Remember, type SetupMemory, takeOut, toSave } from "./database-setup";
import { setupPath } from "./draft";
import { TopHints } from "./Hints";

/** Names read while building: the server never sees them. */
export function BuildVariables({ names }: { names: string[] }) {
  if (names.length === 0) return null;
  return (
    <div className="pad new-needs">
      <h3>Dibaca saat build, bukan di server</h3>
      <p className="new-note">
        <code>{names.join(", ")}</code>
      </p>
      <p className="new-note">
        Build berjalan di GitHub dan nilainya ikut terkirim ke peramban pengunjung, jadi jangan isi
        dengan rahasia. Isi nilainya di langkah Pengaturan. Untuk berkas deployment yang sudah ada
        di repositori, tulis di <code>build_env</code>.
      </p>
    </div>
  );
}

/**
 * Variables of the server, by the names in .env.example. Values live only in the memory of the page: they are never part
 * of the draft in the browser's storage.
 */
export function VariablesStep({
  app,
  form,
  inspection,
  memory,
  remember,
  neighbours,
  onNext,
}: {
  app: string;
  form: AppForm;
  inspection: Inspection;
  memory: SetupMemory;
  remember: Remember;
  neighbours: Neighbour[];
  onNext: () => void;
}) {
  const {
    data: env,
    error,
    reload,
  } = useLive(
    useCallback(() => getEnv(app), [app]),
    null,
  );
  const { unlocked, ask } = useUnlock(app);
  const { values } = memory;
  /** A name that is emptied again is not sent. */
  const type = (name: string, value: string) =>
    remember((old) => {
      const { [name]: _, ...others } = old.values;
      return { ...old, values: value === "" ? others : { ...others, [name]: value } };
    });
  const [attempted, setAttempted] = useState(false);
  const [saving, setSaving] = useState(false);
  const [problem, setProblem] = useState<unknown>(null);
  /** Changes after pasting, so that the pasted secrets are thrown away. */
  const [round, setRound] = useState(0);
  // The next step is the answer; a notification would only cover its button.
  const change = useChange(app, reload, reload, true);

  const needs = form.base?.required_env;
  const required = Array.isArray(needs) ? needs.map(String) : [];
  const names = inspection.envNames;
  const known = names.filter(({ buildTime }) => !buildTime).map(({ name }) => name);
  const saved = env?.keys ?? [];
  const owned = Object.fromEntries(
    Object.entries(env?.locked ?? {}).map(([name, database]) => [name, database.name]),
  );
  const rows = [...new Set([...required, ...known])].filter((name) => !Object.hasOwn(owned, name));
  const typed = toSave(values, saved, owned);
  const covers = Object.keys(memory.lines).every((name) => Object.hasOwn(owned, name));
  /** From a pasted .env, without an input of their own. */
  const others = Object.keys(typed).filter((name) => !rows.includes(name));
  const count = Object.keys(typed).length;
  const missing = rows.filter(
    (name) => required.includes(name) && !saved.includes(name) && !typed[name],
  );

  const submit = async (event: FormEvent) => {
    event.preventDefault();
    if (saving || !env) return;
    if (missing.length > 0 && !attempted) return setAttempted(true);
    if (count === 0) return onNext();
    setSaving(true);
    setProblem(null);
    try {
      if (unlocked || (await ask())) {
        await change(
          { code: "", signal: new AbortController().signal },
          `${count} variabel tersimpan`,
          () => saveEnv(app, typed),
        );
        remember((old) => ({ ...old, values: {} }));
        onNext();
        return;
      }
    } catch (error) {
      setProblem(error);
    }
    setSaving(false);
  };

  return (
    <>
      <DatabaseLines
        names={Object.keys(memory.lines)}
        owned={owned}
        check={!covers}
        onBack={(name) => remember((old) => putBack(old, name))}
        action={
          !covers && (
            <Link className="btn sm" to={setupPath(app, "database")}>
              Buka langkah Database
            </Link>
          )
        }
      >
        {covers
          ? "Sudah diatur oleh database yang terhubung."
          : "Baris ini tidak disimpan di sini. Pakai di langkah Database, atau jadikan variabel biasa."}
      </DatabaseLines>
      <form onSubmit={submit} noValidate>
        <Card
          title="Variabel lingkungan"
          text={
            rows.length > 0
              ? "Namanya diambil dari repositori. Isi yang dibutuhkan; sisanya dapat menyusul di halaman aplikasi."
              : "Repositori tidak mencantumkan nama variabel. Lewati langkah ini jika aplikasi tidak membutuhkannya."
          }
        >
          <div>
            {error !== null && (
              <div className="pad app-key">
                <Notice
                  status="bad"
                  title="Daftar variabel tidak dapat dimuat"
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
            <div className="pad new-env">
              <TopHints
                items={placeWarnings(inspection.warnings).filter(({ field }) => field === "env")}
              />
              {rows.map((name) => {
                const lacking = attempted && missing.includes(name);
                return (
                  <div key={name}>
                    <Field
                      label={
                        <span className="connection-name">
                          <code>{name}</code>
                          {required.includes(name) && <Pill status="warn">Wajib</Pill>}
                          {saved.includes(name) && <Pill status="ok">Tersimpan</Pill>}
                        </span>
                      }
                    >
                      <input
                        type="password"
                        name={name}
                        value={values[name] ?? ""}
                        placeholder={
                          saved.includes(name) ? "Biarkan kosong agar tidak berubah" : ""
                        }
                        autoComplete="off"
                        aria-invalid={lacking}
                        aria-describedby={lacking ? `env-${name}` : undefined}
                        onChange={(event) => type(name, event.target.value)}
                      />
                    </Field>
                    {!saved.includes(name) && (
                      <Suggest
                        name={name}
                        value={values[name] ?? ""}
                        from="local"
                        neighbours={neighbours}
                        onPick={(address) => type(name, address)}
                      />
                    )}
                    {lacking && (
                      <p className="err" id={`env-${name}`}>
                        Tanpa nilai ini, deployment akan ditolak.
                      </p>
                    )}
                  </div>
                );
              })}
              {others.length > 0 && (
                <p className="new-hint">
                  Ikut disimpan dari isi .env: <code>{others.join(", ")}</code>
                </p>
              )}
              {Object.keys(owned).length > 0 && (
                <p className="new-hint">
                  Diatur di Database: <code>{Object.keys(owned).join(", ")}</code>
                </p>
              )}
            </div>
            <BuildVariables
              names={unsetBuildNames(names, [...saved, ...Object.keys(typed)], form.buildEnv)}
            />
          </div>
        </Card>
        {problem !== null && (
          <div className="new-gap">
            <Notice status="bad" title="Variabel belum pasti tersimpan">
              {problemText(problem)}
            </Notice>
          </div>
        )}
        <div className="acts new-end">
          <p className="dim">Nilai langsung disimpan di server dan tidak ditampilkan lagi.</p>
          <Link className="btn" to={setupPath(app, "database")}>
            Kembali
          </Link>
          <button type="submit" className="btn go" aria-disabled={saving || !env}>
            {saving && <Spinner />}
            {count > 0
              ? "Simpan dan lanjutkan"
              : attempted && missing.length > 0
                ? "Lanjutkan tanpa mengisi"
                : "Lanjutkan"}
          </button>
        </div>
      </form>
      {env && (
        <details className="new-paste">
          <summary>Tempel isi berkas .env</summary>
          <Paste
            key={round}
            app={app}
            keys={saved}
            unlocked={unlocked}
            setup
            take={(pasted) => {
              const { memory: next, rest } = takeOut(
                memory,
                pasted,
                inspection.database?.variables ?? [],
                owned,
              );
              remember(() => next);
              return rest;
            }}
            reload={reload}
            onSaved={() => {
              setRound(round + 1);
              reload();
            }}
          />
        </details>
      )}
    </>
  );
}
