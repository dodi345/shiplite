import type { ReactNode } from "react";
import type { AppType } from "../../api";
import { type AppForm, isPhpCommand, needsRuntime } from "../../lib/manifest";
import { Field } from "../../ui/controls";
import { type FieldKey, fieldProps, PLAIN, Problem, type Problems } from "./fields";

/** Isian lanjutan sebagai teks, persis seperti yang diketik. */
export type Inputs = Record<
  "version" | "build" | "package" | "start" | "port" | "health" | "memory" | "shared" | "release",
  string
> & { backup: boolean };
type TextKey = Exclude<keyof Inputs, "backup">;

export const toInputs = (form: Omit<AppForm, "name" | "domain">): Inputs => ({
  version: form.version,
  build: form.build,
  package: form.package.join(" "),
  start: form.start,
  port: form.port === null ? "" : String(form.port),
  health: form.health,
  memory: form.memory,
  shared: form.shared.join(" "),
  release: form.release,
  backup: form.backup,
});
export const words = (text: string) => text.split(/[\s,]+/).filter(Boolean);

const START: Record<AppType, { label: string; hint?: string }> = {
  node: { label: "Perintah menjalankan aplikasi" },
  python: {
    label: "Perintah menjalankan aplikasi",
    hint: "{port} diganti dengan nomor port aplikasi. Untuk FastAPI: python -m uvicorn app.main:app --port {port}",
  },
  binary: { label: "Perintah menjalankan aplikasi" },
  php: {
    label: "Folder publik",
    hint: "Folder yang berisi index.php. Aplikasi dengan server sendiri dapat memakai perintah, misalnya php server.php.",
  },
  static: { label: "Folder publik", hint: "Folder hasil build yang berisi index.html." },
};
const RELEASE: Record<AppType, string> = {
  node: "node dist/migrate.js",
  python: "python -m app.migrate",
  php: "php artisan migrate --force",
  binary: "./app migrate",
  static: "",
};

/** Pengaturan lanjutan: terisi sendiri menurut bahasanya. `reserved` = port yang sudah dipesan aplikasi ini. */
export function AdvancedSettings({
  type,
  inputs,
  problems,
  versions,
  reserved,
  open,
  onOpen,
  onChange,
}: {
  type: AppType;
  inputs: Inputs;
  problems: Problems;
  /** Versi yang dapat dipilih; kosong = diketik. */
  versions: string[];
  reserved: number | null;
  open: boolean;
  onOpen: (open: boolean) => void;
  onChange: (values: Partial<Inputs>, field: FieldKey) => void;
}) {
  const input = (key: TextKey, label: string, hint?: ReactNode, readOnly = false) => (
    <div>
      <Field label={label} hint={hint}>
        <input
          {...PLAIN}
          {...fieldProps(key, problems)}
          value={inputs[key]}
          readOnly={readOnly}
          onChange={(event) => onChange({ [key]: event.target.value }, key)}
        />
      </Field>
      <Problem field={key} problems={problems} />
    </div>
  );
  const isReserved = reserved !== null && inputs.port === String(reserved);
  const portHint = isReserved
    ? "Sudah dipesan untuk aplikasi ini."
    : type !== "php" || isPhpCommand(inputs.start)
      ? "Aplikasi harus menerima koneksi di port ini. Kosongkan agar dipilih otomatis."
      : "Kosongkan agar dipilih otomatis.";

  return (
    <details open={open} onToggle={(event) => onOpen(event.currentTarget.open)}>
      <summary>Pengaturan lanjutan</summary>
      <p className="dim">Terisi otomatis sesuai bahasa yang dipilih. Sesuaikan jika diperlukan.</p>
      {versions.length > 0 ? (
        <div>
          <Field label="Versi">
            <select
              {...fieldProps("version", problems)}
              value={inputs.version}
              onChange={(event) => onChange({ version: event.target.value }, "version")}
            >
              {(versions.includes(inputs.version) ? versions : [inputs.version, ...versions]).map(
                (version) => (
                  <option key={version}>{version}</option>
                ),
              )}
            </select>
          </Field>
          <Problem field="version" problems={problems} />
        </div>
      ) : needsRuntime(type) ? (
        input("version", "Versi")
      ) : (
        input(
          "version",
          type === "binary" ? "Versi Go untuk build" : "Versi Node untuk build",
          "Kosongkan jika build tidak membutuhkannya.",
        )
      )}
      {input("build", "Perintah build", "Dijalankan di GitHub. Kosongkan jika tidak ada.")}
      {input(
        "package",
        "Berkas yang dikirim ke server",
        "Pisahkan dengan spasi. Semuanya harus ada setelah build.",
      )}
      {input("start", START[type].label, START[type].hint)}
      {type !== "static" && (
        <>
          {input(
            "health",
            "Jalur pemeriksaan kesehatan",
            "Aplikasi harus menjawab alamat ini dengan status 200. Gunakan / jika tidak ada.",
          )}
          {input(
            "release",
            "Perintah sebelum versi baru aktif",
            `Opsional, dijalankan sekali pada setiap deployment, misalnya ${RELEASE[type]}. Jika gagal, deployment dibatalkan.`,
          )}
          <div className="pair">
            {input("memory", "Batas RAM", "Misalnya 256M atau 1G.")}
            {input("port", "Port", portHint, isReserved)}
          </div>
          {input(
            "shared",
            "Folder data yang tetap ada setelah deployment",
            "Pisahkan dengan spasi. Isi folder lain diganti pada setiap deployment.",
          )}
          {words(inputs.shared).length > 0 && (
            <label className="c">
              <input
                type="checkbox"
                checked={inputs.backup}
                onChange={(event) => onChange({ backup: event.target.checked }, "backup")}
              />
              <span>Sertakan folder ini dalam cadangan harian</span>
            </label>
          )}
        </>
      )}
    </details>
  );
}
