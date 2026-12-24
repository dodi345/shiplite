import { useCallback, useEffect, useState } from "react";
import { Link } from "react-router";
import { type DatabaseView, getEnv, linkDatabase, unlinkDatabase } from "../../api";
import {
  chosenVariables,
  PART_LABELS,
  shownRows,
  type VariableForm,
  type VariableRow,
  variableRows,
  variablesProblem,
} from "../../lib/database-words";
import { useOverview } from "../../overview";
import { Field, Segmented } from "../../ui/controls";
import { useUnlock } from "../../ui/dialog";
import { FieldProblem, FormDialog } from "../../ui/form-dialog";
import { useChange } from "../app/Env";
import { useLive } from "../app/use-live";
import { ENGINE_LABELS } from "./parts";

/** An app of the space that can use a database: a static site has no variables, the panel has its own. */
export function useLinkableApps() {
  const apps = useOverview().data?.apps ?? [];
  return apps.filter(({ name, type }) => name !== "panel" && type !== "static");
}

/**
 * Link a database of the space and an app of the space. One of the two is known already and has one entry in its list;
 * the other is chosen here.
 */
export function LinkDialog({
  databases,
  apps,
  onLinked,
  onClose,
}: {
  databases: DatabaseView[];
  apps: string[];
  onLinked: () => void;
  onClose: () => void;
}) {
  const [id, setId] = useState(databases.length === 1 ? (databases[0]?.id ?? "") : "");
  const [app, setApp] = useState(apps.length === 1 ? (apps[0] ?? "") : "");
  const [form, setForm] = useState<VariableForm>("fields");
  const [rows, setRows] = useState<VariableRow[]>([]);
  const [replace, setReplace] = useState(false);
  const { unlocked } = useUnlock(app);
  const { data, error } = useLive(
    useCallback(async () => (app === "" ? null : { app, env: await getEnv(app) }), [app]),
    null,
  );
  // The answer for the app chosen before stays until the next one arrives.
  const env = data?.app === app ? data.env : null;
  useEffect(() => {
    if (env === null) return;
    const locked = env.locked ?? {};
    const start = variableRows(env.keys.filter((key) => !Object.hasOwn(locked, key)));
    setForm(start.form);
    setRows(start.rows);
    setReplace(false);
  }, [env]);

  const change = useChange(app, onLinked);
  const deployed = useOverview().data?.apps.find(({ name }) => name === app)?.current != null;
  const database = databases.find((item) => item.id === id);
  const variables = chosenVariables(form, rows);
  const taken = variables.filter(({ name }) => env?.keys.includes(name)).map(({ name }) => name);

  return (
    <FormDialog
      title="Hubungkan database ke aplikasi"
      text="Alamat dan kata sandi database disimpan di variabel aplikasi, lalu diatur dari halaman Database."
      action={deployed ? "Hubungkan dan mulai ulang" : "Hubungkan"}
      busyText={deployed ? `Menyimpan dan memulai ulang ${app}…` : "Menyimpan…"}
      code={env !== null && !unlocked}
      ready={env !== null && database !== undefined}
      check={() => {
        const problem = variablesProblem(form, rows, env?.locked);
        if (problem !== null) throw new FieldProblem(problem.id ?? "", problem.text);
        if (taken.length > 0 && !replace)
          throw new FieldProblem("replace", "Setujui penggantian nilainya untuk melanjutkan.");
      }}
      run={(input) =>
        change(input, `${database?.name} terhubung ke ${app}`, () =>
          linkDatabase(id, { app, variables, ...(taken.length > 0 && { replace: true }) }),
        )
      }
      onClose={onClose}
    >
      {(field) => (
        <>
          {databases.length > 1 && (
            <Field label="Database">
              <select value={id} onChange={(event) => setId(event.target.value)}>
                {id === "" && <option value="">Pilih database</option>}
                {databases.map((item) => (
                  <option key={item.id} value={item.id}>
                    {item.name} ({ENGINE_LABELS[item.engine]})
                  </option>
                ))}
              </select>
            </Field>
          )}
          {apps.length > 1 && (
            <Field label="Aplikasi">
              <select value={app} onChange={(event) => setApp(event.target.value)}>
                {app === "" && <option value="">Pilih aplikasi</option>}
                {apps.map((name) => (
                  <option key={name}>{name}</option>
                ))}
              </select>
            </Field>
          )}
          {error !== null && (
            <p className="err" role="alert">
              {error}
            </p>
          )}
          {app !== "" && env === null && error === null && <p className="page-state">Memuat…</p>}
          {env !== null && (
            <>
              <div className="db-mode">
                <Segmented
                  label="Bentuk variabel"
                  value={form}
                  options={[
                    ["fields", "Isian terpisah"],
                    ["url", "Satu alamat"],
                    ["both", "Keduanya"],
                  ]}
                  onChange={setForm}
                />
              </div>
              <p className="db-note">
                Sesuaikan dengan nama yang dibaca aplikasi. Kosongkan yang tidak diperlukan.
              </p>
              <div className="db-names">
                {shownRows(form, rows).map((row) => (
                  <label key={row.id}>
                    <span>{PART_LABELS[row.part]}</span>
                    <input
                      className="mono"
                      value={row.name}
                      onChange={(event) =>
                        setRows(
                          rows.map((old) =>
                            old.id === row.id ? { ...old, name: event.target.value } : old,
                          ),
                        )
                      }
                      autoComplete="off"
                      autoCapitalize="none"
                      spellCheck={false}
                      {...field(row.id)}
                    />
                  </label>
                ))}
              </div>
              {taken.length > 0 && (
                <label className="c db-consent">
                  <input
                    type="checkbox"
                    name="replace"
                    checked={replace}
                    onChange={(event) => setReplace(event.target.checked)}
                  />
                  <span>
                    Ganti nilai yang sekarang
                    <small>{taken.join(", ")} sudah berisi nilai.</small>
                  </span>
                </label>
              )}
              <p className="db-note">
                Data di database yang dipakai aplikasi sebelumnya tidak ikut dipindahkan.
              </p>
            </>
          )}
        </>
      )}
    </FormDialog>
  );
}

/** What becomes of the variables when an app stops using a database. */
export function UnlinkDialog({
  database,
  app,
  onUnlinked,
  onClose,
}: {
  database: DatabaseView;
  app: string;
  onUnlinked: () => void;
  onClose: () => void;
}) {
  const [keep, setKeep] = useState(true);
  const { unlocked } = useUnlock(app);
  const change = useChange(app, onUnlinked);
  const names = database.links.find((link) => link.app === app)?.variables.map(({ name }) => name);
  const choices = [
    {
      value: true,
      title: "Jadikan variabel biasa",
      text: "Aplikasi tetap memakai database ini, tetapi variabelnya Anda atur sendiri.",
    },
    {
      value: false,
      title: "Hapus variabelnya",
      text: "Aplikasi dimulai ulang tanpa database ini.",
    },
  ];
  return (
    <FormDialog
      title={`Lepas ${database.name} dari ${app}?`}
      text="Database dan isinya tidak dihapus."
      action={keep ? "Lepas" : "Lepas dan hapus variabel"}
      busyText="Melepas database…"
      danger={!keep}
      code={!keep && !unlocked}
      run={(input) =>
        change(input, `${database.name} dilepas dari ${app}`, () =>
          unlinkDatabase(database.id, app, keep),
        )
      }
      onClose={onClose}
    >
      {() => (
        <>
          <fieldset className="app-choice">
            <legend className="sr-only">Variabel aplikasi</legend>
            {choices.map(({ value, title, text }) => (
              <label key={title} className="c">
                <input
                  type="radio"
                  name="keep"
                  checked={keep === value}
                  onChange={() => setKeep(value)}
                />
                <span>
                  {title}
                  <small>{text}</small>
                </span>
              </label>
            ))}
          </fieldset>
          {names && (
            <p className="app-replaced">
              Variabel: <code>{names.join(", ")}</code>
            </p>
          )}
        </>
      )}
    </FormDialog>
  );
}

/** Link to the page of a database. */
export const databasePage = (id: string) => `/databases/${id}`;
export const DatabaseLink = ({ id, name }: Pick<DatabaseView, "id" | "name">) => (
  <Link to={databasePage(id)}>{name}</Link>
);
