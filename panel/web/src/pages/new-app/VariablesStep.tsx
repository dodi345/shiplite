import { type FormEvent, useCallback, useState } from "react";
import { Link } from "react-router";
import { getEnv, type Inspection, saveEnv } from "../../api";
import { placeWarnings } from "../../lib/inspection";
import type { AppForm } from "../../lib/manifest";
import { Card, Field, Notice, Pill, Spinner } from "../../ui/controls";
import { useUnlock } from "../../ui/dialog";
import { problemText } from "../../ui/jobs";
import { Paste, useChange } from "../app/Env";
import { useLive } from "../app/use-live";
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
        dengan rahasia. Simpan nilainya di berkas <code>.env.production</code> di repositori, atau
        tulis di depan perintah build.
      </p>
    </div>
  );
}

/**
 * Variables of the server, by the names in .env.example. Values live only in this component: they are never part of
 * the draft in the browser's storage.
 */
export function VariablesStep({
  app,
  form,
  inspection,
  onNext,
}: {
  app: string;
  form: AppForm;
  inspection: Inspection;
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
  const [values, setValues] = useState<Record<string, string>>({});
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
  const rows = [...new Set([...required, ...known])];
  const typed = Object.fromEntries(Object.entries(values).filter(([, value]) => value !== ""));
  const count = Object.keys(typed).length;
  const missing = required.filter((name) => !saved.includes(name) && !typed[name]);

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
                        onChange={(event) => setValues({ ...values, [name]: event.target.value })}
                      />
                    </Field>
                    {lacking && (
                      <p className="err" id={`env-${name}`}>
                        Tanpa nilai ini, deployment akan ditolak.
                      </p>
                    )}
                  </div>
                );
              })}
            </div>
            <BuildVariables
              names={names.filter(({ buildTime }) => buildTime).map(({ name }) => name)}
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
          <Link className="btn" to={setupPath(app, "check")}>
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
