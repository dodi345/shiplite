import type { ReactNode } from "react";
import type { AppType } from "../../api";
import type { PlacedWarning } from "../../lib/inspection";
import { type AppForm, type dailyBackup, isPhpCommand, needsRuntime } from "../../lib/manifest";
import { joinWords } from "../../lib/runtime-rules";
import { Field } from "../../ui/controls";
import type { Language } from "../../ui/logos";
import { type FieldKey, fieldProps, PLAIN, Problem, type Problems } from "./fields";
import { Hints } from "./Hints";

/** Isian lanjutan sebagai teks, persis seperti yang diketik. */
export type Inputs = Record<
  | "version"
  | "build"
  | "package"
  | "start"
  | "port"
  | "health"
  | "memory"
  | "shared"
  | "release"
  | "directory"
  | "paths",
  string
> &
  Pick<AppForm, "backup" | "buildEnv">;
export type TextKey = Exclude<keyof Inputs, "backup" | "buildEnv">;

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
  directory: form.directory,
  paths: form.paths.join(" "),
  buildEnv: form.buildEnv,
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
const BUILD_VERSION: Partial<Record<Language, string>> = {
  static: "Versi Node untuk build",
  go: "Versi Go untuk build",
  rust: "Versi Rust untuk build",
  bun: "Versi Bun untuk build",
};

export type SettingsProps = {
  type: AppType;
  language: Language;
  inputs: Inputs;
  daily: ReturnType<typeof dailyBackup>;
  problems: Problems;
  /** Versi yang dapat dipilih; kosong = diketik. */
  versions: string[];
  /** Port yang sudah dipesan aplikasi ini. */
  reserved: number | null;
  /** Warnings of the engine, shown at their input. */
  hints: PlacedWarning[];
  /** The file in the repository decides; nothing can be changed here. */
  locked: boolean;
  onChange: (values: Partial<Inputs>, field: FieldKey) => void;
};

/** Settings that apply to this language, in the order of the page. */
export function settingsFor(type: AppType, language: Language): TextKey[] {
  if (type === "static") return ["version", "build", "package", "start", "directory"];
  return [
    ...(language === "other" ? [] : (["version"] as const)),
    ...(["build", "package", "start", "health", "release", "memory", "port", "shared"] as const),
    ...(["directory", "paths"] as const),
  ];
}

/** One setting with its label, explanation, warnings and problem. */
export function Setting({ field, ...props }: SettingsProps & { field: TextKey }) {
  const { type, language, inputs, problems, versions, reserved, hints, locked, onChange } = props;
  const input = (label: string, hint?: ReactNode, readOnly = locked) => (
    <div>
      <Field label={label} hint={hint}>
        <input
          {...PLAIN}
          {...fieldProps(field, problems)}
          value={inputs[field]}
          readOnly={readOnly}
          onChange={(event) => onChange({ [field]: event.target.value }, field)}
        />
      </Field>
      <Problem field={field} problems={problems} />
      <Hints items={hints.filter((hint) => hint.field === field)} />
    </div>
  );
  switch (field) {
    case "version":
      if (versions.length === 0)
        return needsRuntime(type)
          ? input("Versi")
          : input(
              BUILD_VERSION[language] ?? "Versi untuk build",
              "Kosongkan jika build tidak membutuhkannya.",
            );
      return (
        <div>
          <Field label="Versi">
            <select
              {...fieldProps("version", problems)}
              value={inputs.version}
              onChange={(event) => onChange({ version: event.target.value }, "version")}
            >
              {inputs.version === "" && (
                <option value="" disabled>
                  Pilih versi
                </option>
              )}
              {(versions.includes(inputs.version) || inputs.version === ""
                ? versions
                : [inputs.version, ...versions]
              ).map((version) => (
                <option key={version}>{version}</option>
              ))}
            </select>
          </Field>
          <Problem field="version" problems={problems} />
          <Hints items={hints.filter((hint) => hint.field === "version")} />
        </div>
      );
    case "build":
      return input("Perintah build", "Dijalankan di GitHub. Kosongkan jika tidak ada.");
    case "package":
      return input(
        "Berkas yang dikirim ke server",
        "Pisahkan dengan spasi. Semuanya harus ada setelah build.",
      );
    case "start":
      return input(START[type].label, START[type].hint);
    case "health":
      return input(
        "Jalur pemeriksaan kesehatan",
        "Aplikasi harus menjawab alamat ini dengan status 200. Gunakan / jika tidak ada.",
      );
    case "release":
      return input(
        "Perintah sebelum versi baru aktif",
        `Opsional, dijalankan sekali pada setiap deployment, misalnya ${RELEASE[type]}. Jika gagal, deployment dibatalkan.`,
      );
    case "directory":
      return input(
        "Folder aplikasi di repositori",
        "Build berjalan dan berkas diambil dari folder ini. Kosongkan jika dari folder utama.",
      );
    case "paths":
      return input(
        "Bagian domain untuk aplikasi ini",
        "Untuk domain yang dipakai bersama aplikasi lain, misalnya /api. Kosongkan jika aplikasi ini menjawab seluruh domain.",
      );
    case "memory":
      return input("Batas RAM", "Misalnya 256M atau 1G.");
    case "port": {
      const isReserved = reserved !== null && inputs.port === String(reserved);
      const hint = isReserved
        ? "Sudah dipesan untuk aplikasi ini."
        : locked
          ? undefined
          : type !== "php" || isPhpCommand(inputs.start)
            ? "Aplikasi harus menerima koneksi di port ini. Kosongkan agar dipilih otomatis."
            : "Kosongkan agar dipilih otomatis.";
      return input("Port", hint, locked || isReserved);
    }
    case "shared": {
      const folders = words(inputs.shared);
      const { paths, ticked, tick } = props.daily;
      const partly = paths.join() !== folders.join();
      return (
        <div>
          {input(
            "Folder data yang tetap ada setelah deployment",
            "Pisahkan dengan spasi. Isi folder lain diganti pada setiap deployment.",
          )}
          {folders.length > 0 && (
            <label className="c">
              <input
                type="checkbox"
                checked={ticked}
                onChange={(event) => onChange({ backup: event.target.checked && tick }, "backup")}
              />
              <span>
                Sertakan {partly ? joinWords(paths) : "folder ini"} dalam cadangan harian
                {partly && ticked && (
                  <span className="dim">. Isi lain dari folder data tidak ikut dicadangkan.</span>
                )}
              </span>
            </label>
          )}
        </div>
      );
    }
  }
}

/** Pengaturan lanjutan: terisi sendiri menurut bahasanya. `without` = settings already shown above. */
export function AdvancedSettings({
  without,
  open,
  onOpen,
  ...props
}: SettingsProps & {
  without: ReadonlySet<TextKey>;
  open: boolean;
  onOpen: (open: boolean) => void;
}) {
  const fields = settingsFor(props.type, props.language).filter((field) => !without.has(field));
  const advice = props.hints.filter(({ field }) => fields.some((key) => key === field)).length;
  const paired = fields.includes("memory") && fields.includes("port");
  return (
    <details open={open} onToggle={(event) => onOpen(event.currentTarget.open)}>
      <summary>
        Pengaturan lanjutan{advice > 0 && <span className="dim"> · {advice} saran</span>}
      </summary>
      <p className="dim">Terisi otomatis. Sesuaikan jika diperlukan.</p>
      {fields.map((field) => {
        if (paired && field === "port") return null;
        if (paired && field === "memory")
          return (
            <div key={field} className="pair">
              <Setting {...props} field="memory" />
              <Setting {...props} field="port" />
            </div>
          );
        return <Setting key={field} {...props} field={field} />;
      })}
    </details>
  );
}
