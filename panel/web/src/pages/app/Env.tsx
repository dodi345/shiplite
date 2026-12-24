import { useCallback, useEffect, useRef, useState } from "react";
import { Link } from "react-router";
import { type EnvKeys, getEnv, type RestartResult, removeEnv, saveEnv, unlockApp } from "../../api";
import { sentence } from "../../format";
import { IconLock } from "../../icons";
import { ActionProblem } from "../../lib/action-problem";
import { answerLost } from "../../lib/backup-outcome";
import { type DotenvProblem, envNameProblem, parseDotenv } from "../../lib/dotenv";
import { useToast } from "../../toast";
import { Card, Empty, Field, Notice, Pill } from "../../ui/controls";
import { type RunInput, unlessClosed, useUnlock } from "../../ui/dialog";
import { FieldProblem, FormDialog } from "../../ui/form-dialog";
import { useLive } from "./use-live";

/** Dialog yang sedang terbuka. `name` null = variabel baru dengan nama yang diketik. */
type Open =
  | { kind: "set"; name: string | null; replaces: boolean }
  | { kind: "remove"; name: string };

const PROBLEMS_SHOWN = 20;

export function EnvTab({
  name,
  deployed,
  onChanged,
}: {
  name: string;
  /** false = belum pernah di-deploy: nilainya hanya disimpan, tidak ada yang dimulai ulang. */
  deployed: boolean;
  onChanged: () => void;
}) {
  return name === "panel" ? (
    <Card>
      <Empty
        title="Variabel panel diatur di Sambungan"
        action={
          <Link className="btn" to="/connections/notifications">
            Atur notifikasi
          </Link>
        }
      >
        Telegram dan Discord diatur di Sambungan › Notifikasi, zona waktu di Pengaturan › Ringkasan
        harian.
      </Empty>
    </Card>
  ) : (
    <Variables app={name} deployed={deployed} onChanged={onChanged} />
  );
}

/**
 * Mengirim perubahan (dengan kode 2FA jika terkunci) dan menyampaikan hasil mulai ulangnya. `onSaved` hanya setelah
 * pasti tersimpan; jika jawabannya hilang, cukup `reload`, supaya dialog dan isiannya tetap ada.
 */
/** `quiet` = the page shows the success itself; failures are always notified. */
export function useChange(app: string, reload: () => void, onSaved = reload, quiet = false) {
  const toast = useToast();
  return async (
    { code, signal }: RunInput,
    done: string,
    request: () => Promise<{ restart: RestartResult | null }>,
  ) => {
    if (code) await unlessClosed(signal, unlockApp(app, code));
    const { restart } = await request().catch((error: unknown) => {
      if (!answerLost(error)) throw error;
      reload();
      // Engine masih dapat mengembalikan nilai lama setelah daftar ini dibaca.
      throw new ActionProblem(
        "Belum diketahui apakah perubahan tersimpan. Hasil akhirnya dapat memerlukan beberapa menit. Muat ulang halaman sebelum mengandalkan daftar variabel dan status aplikasi.",
        { unsure: true },
      );
    });
    // No variable changed, so the app went on running.
    if (restart === null) {
      if (!quiet) toast.show({ tone: "ok", title: done });
      return onSaved();
    }
    const reason = sentence(restart.error);
    // Dilempar supaya dialog tetap terbuka bersama isiannya, untuk diperbaiki.
    if (restart.reverted)
      throw new Error(
        `Perubahan dibatalkan karena ${app} gagal dimulai ulang. Nilai sebelumnya sudah dikembalikan. Penyebab: ${reason}`,
      );
    if (restart.ok) {
      if (!quiet)
        toast.show({
          tone: "ok",
          title: restart.skipped
            ? `${done}. Dipakai pada deployment pertama.`
            : `${done}. ${app} berjalan normal.`,
        });
    } else
      toast.show({
        tone: "bad",
        title: `${done}, tetapi ${app} gagal dimulai ulang`,
        description: `${reason} Periksa tab Log.`,
      });
    onSaved();
  };
}

function Variables({
  app,
  deployed,
  onChanged,
}: {
  app: string;
  deployed: boolean;
  onChanged: () => void;
}) {
  const {
    data: env,
    error,
    reload,
  } = useLive(
    useCallback(() => getEnv(app), [app]),
    null,
  );
  const { unlocked } = useUnlock(app);
  const [open, setOpen] = useState<Open | null>(null);
  const [pasting, setPasting] = useState(false);
  const changed = () => {
    reload();
    onChanged();
  };
  const close = () => setOpen(null);
  const locked = env?.locked ?? {};
  const rows = env
    ? [
        // Variabel wajib yang ada tetapi kosong juga disebut di `missing`: cukup satu baris, dan tetap dapat dihapus.
        ...env.missing.map((key) => ({ key, filled: false, exists: env.keys.includes(key) })),
        ...env.keys
          .filter((key) => !env.missing.includes(key))
          .map((key) => ({ key, filled: true, exists: true })),
      ]
    : [];

  return (
    <Card
      title="Variabel lingkungan"
      text={
        unlocked ? "Akses perubahan terbuka selama 10 menit." : "Perubahan memerlukan kode 2FA."
      }
      actions={
        <>
          <button
            type="button"
            className="btn sm"
            aria-expanded={pasting}
            disabled={!env}
            onClick={() => setPasting(!pasting)}
          >
            {pasting ? "Tutup" : "Tempel .env"}
          </button>
          <button
            type="button"
            className="btn sm go"
            disabled={!env}
            onClick={() => setOpen({ kind: "set", name: null, replaces: false })}
          >
            Tambah variabel
          </button>
        </>
      }
      footer={
        <span>
          {deployed
            ? "Aplikasi dimulai ulang setelah perubahan disimpan. Jika gagal, nilai sebelumnya dikembalikan."
            : "Nilai disimpan sekarang dan dipakai pada deployment pertama."}
        </span>
      }
    >
      <div>
        {pasting && env && (
          <Paste
            app={app}
            keys={env.keys}
            locked={locked}
            unlocked={unlocked}
            deployed={deployed}
            reload={changed}
            onSaved={() => {
              setPasting(false);
              changed();
            }}
          />
        )}
        {error && (
          <div className="pad">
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
        {!env && !error && <p className="page-state">Memuat…</p>}
        {env && rows.length === 0 && (
          <Empty title="Belum ada variabel">
            Tambahkan satu per satu, atau tempel isi berkas .env sekaligus.
          </Empty>
        )}
        {rows.length > 0 && (
          <ul className="list app-env">
            {rows.map(({ key, filled, exists }) => {
              const database = ownerOf(locked, key);
              return database ? (
                <li key={key}>
                  <div className="app-entry">
                    <code>{key}</code>
                    <span className="dim sm-t">Diatur di Database</span>
                  </div>
                  <Link className="db-owner" to={`/databases/${database.id}`}>
                    <IconLock />
                    <span className="cut">{database.name}</span>
                  </Link>
                </li>
              ) : (
                <li key={key}>
                  <div className="app-entry">
                    <code>{key}</code>
                    <span className="dim sm-t">
                      {filled ? "Nilai disembunyikan" : "Wajib menurut deploy.json"}
                    </span>
                  </div>
                  {!filled && <Pill status="warn">Belum diisi</Pill>}
                  <div className="acts">
                    <button
                      type="button"
                      className="btn sm"
                      onClick={() => setOpen({ kind: "set", name: key, replaces: filled })}
                    >
                      {filled ? "Ganti" : "Isi"}
                      <span className="sr-only"> {key}</span>
                    </button>
                    {exists && (
                      <button
                        type="button"
                        className="btn sm risk"
                        onClick={() => setOpen({ kind: "remove", name: key })}
                      >
                        Hapus<span className="sr-only"> {key}</span>
                      </button>
                    )}
                  </div>
                </li>
              );
            })}
          </ul>
        )}
      </div>
      {open?.kind === "set" && (
        <SetDialog
          app={app}
          deployed={deployed}
          fixed={open.name}
          replaces={open.replaces}
          keys={env?.keys ?? []}
          owners={locked}
          locked={!unlocked}
          onChanged={changed}
          onClose={close}
        />
      )}
      {open?.kind === "remove" && (
        <RemoveDialog
          app={app}
          deployed={deployed}
          name={open.name}
          required={env?.required.includes(open.name) ?? false}
          locked={!unlocked}
          onChanged={changed}
          onClose={close}
        />
      )}
    </Card>
  );
}

type DialogProps = {
  app: string;
  deployed: boolean;
  locked: boolean;
  onChanged: () => void;
  onClose: () => void;
};

type Owners = NonNullable<EnvKeys["locked"]>;
/** The database that sets this variable; undefined = the user does. */
const ownerOf = (locked: Owners, key: string) =>
  Object.hasOwn(locked, key) ? locked[key] : undefined;

/** Teks tombol dan kemajuannya: aplikasi yang belum pernah di-deploy tidak dimulai ulang. */
const saveWords = (app: string, deployed: boolean) =>
  deployed
    ? { action: "Simpan dan mulai ulang", busyText: `Menyimpan dan memulai ulang ${app}…` }
    : { action: "Simpan", busyText: "Menyimpan…" };

function SetDialog({
  app,
  deployed,
  fixed,
  replaces,
  keys,
  owners,
  locked,
  onChanged,
  onClose,
}: DialogProps & { fixed: string | null; replaces: boolean; keys: string[]; owners: Owners }) {
  const [typed, setTyped] = useState("");
  const [value, setValue] = useState("");
  const [blank, setBlank] = useState(false);
  const [refused, setRefused] = useState(false);
  const change = useChange(app, onChanged);
  const name = fixed ?? typed.trim();
  return (
    <FormDialog
      title={fixed === null ? "Tambah variabel" : `${replaces ? "Ganti" : "Isi"} ${fixed}`}
      text={
        deployed
          ? `${app} akan dimulai ulang setelah nilai disimpan.`
          : "Nilai dipakai pada deployment pertama."
      }
      {...saveWords(app, deployed)}
      code={locked}
      check={() => {
        const problem = fixed === null ? envNameProblem(name) : null;
        if (problem !== null) throw new FieldProblem("name", problem);
        const database = ownerOf(owners, name);
        if (database)
          throw new FieldProblem("name", `${name} diatur oleh database ${database.name}.`);
        if (fixed === null && keys.includes(name))
          throw new FieldProblem("name", `${name} sudah ada. Ubah nilainya di barisnya.`);
        if (value === "" && !blank)
          throw new FieldProblem("value", "Isi nilainya, atau centang Kosongkan nilainya.");
      }}
      run={(input) => change(input, `${name} tersimpan`, () => saveEnv(app, { [name]: value }))}
      onClose={onClose}
    >
      {(field) => (
        <>
          {fixed === null && (
            <Field label="Nama">
              <input
                className="mono"
                value={typed}
                onChange={(event) => setTyped(event.target.value)}
                placeholder="NAMA_VARIABEL"
                autoComplete="off"
                autoCapitalize="none"
                spellCheck={false}
                {...field("name")}
              />
            </Field>
          )}
          <Field
            label={replaces ? "Nilai baru" : "Nilai"}
            hint="Satu baris. Nilai yang terdiri dari beberapa baris tidak didukung."
          >
            <input
              type="password"
              value={value}
              onChange={(event) => {
                setValue(event.target.value);
                setRefused(false);
              }}
              onPaste={(event) => {
                const pasted = event.clipboardData.getData("text");
                if (!/[\r\n]/.test(pasted)) return setRefused(false);
                // Peramban mengganti baris baru dengan spasi tanpa pemberitahuan. Yang di ujung tidak berarti.
                event.preventDefault();
                const text = pasted.replace(/^\s*[\r\n]|[\r\n]\s*$/g, "");
                const several = /[\r\n]/.test(text);
                setRefused(several);
                if (several) return;
                const input = event.currentTarget;
                const end = input.value.length;
                input.setRangeText(
                  text,
                  input.selectionStart ?? end,
                  input.selectionEnd ?? end,
                  "end",
                );
                input.dispatchEvent(new Event("input", { bubbles: true }));
              }}
              disabled={blank}
              autoComplete="off"
              {...field("value")}
            />
          </Field>
          <div role="alert">
            {refused && (
              <p className="err">
                Teks yang ditempel terdiri dari beberapa baris, jadi tidak dimasukkan. Ubah dahulu
                menjadi satu baris, misalnya dengan base64, dan pastikan aplikasi Anda membacanya
                dalam bentuk itu.
              </p>
            )}
          </div>
          <label className="c">
            <input
              type="checkbox"
              checked={blank}
              onChange={(event) => {
                setBlank(event.target.checked);
                setRefused(false);
                if (event.target.checked) setValue("");
              }}
            />
            Kosongkan nilainya
          </label>
        </>
      )}
    </FormDialog>
  );
}

function RemoveDialog({
  app,
  deployed,
  name,
  required,
  locked,
  onChanged,
  onClose,
}: DialogProps & { name: string; required: boolean }) {
  const change = useChange(app, onChanged);
  return (
    <FormDialog
      title={`Hapus ${name}?`}
      text={[
        deployed && `${app} akan dimulai ulang. Jika gagal, variabel ini dikembalikan.`,
        required && "Variabel ini wajib menurut deploy.json.",
        !deployed && !required && "Nilainya dihapus dari server.",
      ]
        .filter(Boolean)
        .join(" ")}
      action={deployed ? "Hapus dan mulai ulang" : "Hapus variabel"}
      busyText={deployed ? `Menghapus dan memulai ulang ${app}…` : "Menghapus…"}
      danger
      code={locked}
      run={(input) => change(input, `${name} dihapus`, () => removeEnv(app, name))}
      onClose={onClose}
    />
  );
}

export function Lines({ items }: { items: DotenvProblem[] }) {
  return (
    <ul className="app-problems">
      {items.slice(0, PROBLEMS_SHOWN).map(({ line, message }) => (
        <li key={`${line}-${message}`}>
          <strong>Baris {line}.</strong> {message}
        </li>
      ))}
      {items.length > PROBLEMS_SHOWN && <li>dan {items.length - PROBLEMS_SHOWN} baris lain</li>}
    </ul>
  );
}

/** Tempel isi .env: diperiksa di peramban, dan tidak ada yang dikirim selama masih ada masalah. */
export function Paste({
  app,
  keys,
  locked = {},
  unlocked,
  setup = false,
  deployed = !setup,
  take,
  words: own,
  reload,
  onSaved,
}: {
  app: string;
  keys: string[];
  /** Set by a database: these lines are left out, and named. */
  locked?: Owners;
  unlocked: boolean;
  /** Bagian dari Tambah aplikasi: belum ada yang dimulai ulang, dan isiannya tidak merebut fokus. */
  setup?: boolean;
  deployed?: boolean;
  /** Takes out what is not saved here, such as the lines of a database; the rest is the answer. */
  take?: (values: Record<string, string>, notes: DotenvProblem[]) => Record<string, string>;
  words?: { action: string; hint: string };
  /** Muat ulang daftar, tanpa membuang isian. */
  reload: () => void;
  onSaved: () => void;
}) {
  const [text, setText] = useState("");
  const [problems, setProblems] = useState<DotenvProblem[]>([]);
  const [empty, setEmpty] = useState(false);
  const [ready, setReady] = useState<Pick<
    ReturnType<typeof parseDotenv>,
    "values" | "notes"
  > | null>(null);
  /** Names of lines that a database sets. */
  const [leftOut, setLeftOut] = useState<string[]>([]);
  /** About lines that `take` took, when nothing is left to save. */
  const [told, setTold] = useState<DotenvProblem[]>([]);
  const area = useRef<HTMLTextAreaElement>(null);
  const change = useChange(app, reload, onSaved);
  useEffect(() => {
    if (!setup) area.current?.focus();
  }, [setup]);

  const words = saveWords(app, deployed);
  const action = own?.action ?? (setup ? "Simpan variabel" : words.action);
  const names = Object.keys(ready?.values ?? {});
  const replaced = names.filter((key) => keys.includes(key));
  /** Misalnya .env.example yang belum diisi: nilainya yang sekarang akan hilang. */
  const emptied = replaced.filter((key) => ready?.values[key] === "");
  const fresh = names.length - replaced.length;
  const counts = [
    fresh > 0 && `${fresh} variabel baru ditambahkan`,
    replaced.length > 0 && `${replaced.length} variabel yang sudah ada diganti`,
  ].filter(Boolean);

  const review = () => {
    const read = parseDotenv(text);
    const entries = Object.entries(read.values);
    const kept = entries.filter(([key]) => !ownerOf(locked, key));
    const result = { ...read, values: Object.fromEntries(kept) };
    setLeftOut(entries.filter(([key]) => ownerOf(locked, key)).map(([key]) => key));
    const none = result.problems.length === 0 && Object.keys(result.values).length === 0;
    setProblems(result.problems);
    setTold([]);
    setEmpty(none);
    if (none || result.problems.length > 0) return area.current?.focus();
    const values = take ? take(result.values, result.notes) : result.values;
    if (Object.keys(values).length > 0) return setReady({ ...result, values });
    // Everything was taken out.
    setText("");
    setTold(result.notes);
  };

  return (
    <>
      <form
        className="pad app-paste"
        onSubmit={(event) => {
          event.preventDefault();
          review();
        }}
      >
        <Field
          label="Isi .env"
          hint={
            own
              ? own.hint
              : setup
                ? "Nilai yang tersimpan tidak akan ditampilkan kembali."
                : `Variabel yang sudah ada akan diganti dan variabel baru akan ditambahkan.${
                    deployed ? " Aplikasi hanya dimulai ulang satu kali." : ""
                  }`
          }
        >
          <textarea
            ref={area}
            value={text}
            onChange={(event) => {
              setText(event.target.value);
              setProblems([]);
              setEmpty(false);
            }}
            placeholder="NAMA=nilai"
            autoComplete="off"
            autoCapitalize="none"
            spellCheck={false}
            aria-invalid={problems.length > 0 || empty}
          />
        </Field>
        <div role="alert">
          {empty && (
            <p className="err">
              {leftOut.length > 0
                ? `Tidak ada yang disimpan: ${leftOut.join(", ")} diatur di Database.`
                : "Isi .env masih kosong."}
            </p>
          )}
          {problems.length > 0 && (
            <>
              <p className="err">
                Belum ada yang disimpan. Perbaiki {problems.length} masalah ini:
              </p>
              <Lines items={problems} />
            </>
          )}
        </div>
        <div role="status">{told.length > 0 && <Lines items={told} />}</div>
        <div className="acts">
          <button type="submit" className={setup ? "btn" : "btn go"}>
            {action}
          </button>
        </div>
      </form>
      {ready && (
        <FormDialog
          title={`Simpan ${names.length} variabel?`}
          text={`${counts.join(", ")}. ${
            deployed ? `${app} dimulai ulang satu kali.` : "Dipakai pada deployment pertama."
          }`}
          action={action}
          busyText={words.busyText}
          code={!unlocked}
          run={(input) =>
            change(input, `${names.length} variabel tersimpan`, () => saveEnv(app, ready.values))
          }
          onClose={() => setReady(null)}
        >
          {() => (
            <>
              {replaced.length > 0 && (
                <p className="app-replaced">
                  Diganti: <code>{replaced.join(", ")}</code>
                </p>
              )}
              {emptied.length > 0 && (
                <p className="app-replaced">
                  Dikosongkan: <code>{emptied.join(", ")}</code>
                </p>
              )}
              {leftOut.length > 0 && (
                <p className="app-replaced">
                  Tidak ikut disimpan karena diatur di Database: <code>{leftOut.join(", ")}</code>
                </p>
              )}
              {ready.notes.length > 0 && <Lines items={ready.notes} />}
            </>
          )}
        </FormDialog>
      )}
    </>
  );
}
