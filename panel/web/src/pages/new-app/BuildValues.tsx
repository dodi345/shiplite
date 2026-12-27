import { wantsBackend } from "../../lib/repo-apps";
import { Field } from "../../ui/controls";
import { PLAIN, Problem, type Problems } from "./fields";

/** An app from the same repository that a frontend may call. */
export type Neighbour = {
  name: string;
  /** Its address for a browser, with https://; null = it has no domain. */
  site: string | null;
  /** Its address inside the server; null = its port is not known here. */
  local: string | null;
};

/** One click instead of looking the address up. Only when nothing was typed yet. */
export function Suggest({
  name,
  value,
  from,
  neighbours,
  onPick,
}: {
  /** The variable. */
  name: string;
  value: string;
  from: "site" | "local";
  neighbours: Neighbour[];
  onPick: (address: string) => void;
}) {
  if (value !== "" || !wantsBackend(name)) return null;
  return neighbours.map((app) => {
    const address = app[from];
    return (
      address !== null && (
        <button
          key={app.name}
          type="button"
          className="btn sm new-suggest"
          onClick={() => onPick(address)}
        >
          Pakai alamat {app.name}: {address}
        </button>
      )
    );
  });
}

/** Names that are read while building. The build runs at GitHub, so their values go into the deployment file. */
export function BuildValues({
  names,
  values,
  problems,
  neighbours,
  onChange,
}: {
  names: string[];
  values: Record<string, string>;
  problems: Problems;
  neighbours: Neighbour[];
  onChange: (values: Record<string, string>) => void;
}) {
  const rows = [...new Set([...names, ...Object.keys(values)])];
  if (rows.length === 0) return null;
  const change = (name: string, value: string) => {
    const { [name]: _, ...others } = values;
    onChange(value === "" ? others : { ...others, [name]: value });
  };
  return (
    <fieldset className="new-build">
      <legend>Nilai saat build</legend>
      <p className="new-note">
        Dibaca saat build di GitHub dan ikut terkirim ke peramban pengunjung. Tersimpan terbuka di
        repositori, jadi jangan isi dengan rahasia. Kosongkan yang tidak dibutuhkan.
      </p>
      {rows.map((name) => (
        <div key={name}>
          <Field label={<code>{name}</code>}>
            <input
              {...PLAIN}
              name={name === rows[0] ? "buildEnv" : undefined}
              value={values[name] ?? ""}
              aria-describedby={problems.buildEnv === undefined ? undefined : "new-buildEnv"}
              onChange={(event) => change(name, event.target.value)}
            />
          </Field>
          <Suggest
            name={name}
            value={values[name] ?? ""}
            from="site"
            neighbours={neighbours}
            onPick={(address) => change(name, address)}
          />
        </div>
      ))}
      <Problem field="buildEnv" problems={problems} />
    </fieldset>
  );
}
