import { type FormEvent, type ReactNode, useEffect, useId, useRef, useState } from "react";
import { ApiError } from "../api";
import { CodeInput, Field, Spinner } from "./controls";
import { Dialog, type RunInput, useRunSignal } from "./dialog";
import { problemText } from "./jobs";

/** Isian yang salah: pesannya ditampilkan dan isian dengan `name` itu mendapat fokus. */
export class FieldProblem extends Error {
  constructor(
    readonly field: string,
    message: string,
  ) {
    super(message);
  }
}

/** Atribut untuk satu isian; `name` dipakai FieldProblem. */
export type FieldProps = (name: string) => {
  name: string;
  readOnly: boolean;
  "aria-invalid": boolean;
  "aria-describedby": string | undefined;
};

/**
 * Dialog dengan isian sendiri, dan kode 2FA jika `code`. Tetap terbuka sampai `run` selesai; jika `run` melempar,
 * pesannya ditampilkan dan semua isian selain kode dipertahankan. Untuk konfirmasi tanpa isian, pakai useConfirm.
 */
export function FormDialog({
  title,
  text,
  action,
  busyAction = action,
  busyText,
  danger,
  code: needsCode,
  hold,
  ready = true,
  check,
  run,
  onClose,
  children,
}: {
  title: string;
  text?: ReactNode;
  action: string;
  /** On the button while `run` is at work. */
  busyAction?: string;
  /** Ditampilkan selama `run` berjalan, untuk aksi yang dapat lama. */
  busyText?: string;
  danger?: boolean;
  code?: boolean;
  /** Dialog tidak dapat ditutup selama `run` berjalan, karena jawabannya hanya datang sekali. */
  hold?: boolean;
  /** false = tombolnya belum aktif, misalnya sebelum pesan uji terkirim. */
  ready?: boolean;
  /** Periksa isian sebelum kode; lempar FieldProblem jika ada yang salah. */
  check?: () => void;
  /** `code` kosong jika dialog ini tidak meminta kode. */
  run: (v: RunInput) => Promise<void>;
  onClose: () => void;
  children?: (field: FieldProps) => ReactNode;
}) {
  const formId = useId();
  const errorId = useId();
  const form = useRef<HTMLFormElement>(null);
  /** Dua kiriman dapat tiba sebelum React sempat memasang `busy`. */
  const sending = useRef(false);
  const [code, setCode] = useState("");
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<{ field: string | null; text: ReactNode } | null>(null);
  const { signal: closed, failedAfterClose } = useRunSignal(action);

  useEffect(() => {
    if (!problem?.field) return;
    const field = form.current?.elements.namedItem(problem.field);
    if (field instanceof HTMLElement) field.focus();
  }, [problem]);

  const submit = async (event: FormEvent) => {
    event.preventDefault();
    const signal = closed.current;
    if (sending.current || !ready || !signal) return;
    try {
      check?.();
      if (needsCode && code.length !== 6)
        throw new FieldProblem("code", "Kode 2FA terdiri dari 6 angka.");
    } catch (error) {
      if (!(error instanceof FieldProblem)) throw error;
      return setProblem({ field: error.field, text: error.message });
    }
    sending.current = true;
    setProblem(null);
    setBusy(true);
    try {
      await run({ code: needsCode ? code : "", signal });
      if (!signal.aborted) onClose();
    } catch (error) {
      if (!signal.aborted) {
        sending.current = false;
        setBusy(false);
        // Kode hanya berlaku sekali: kosongkan, isian lain dipertahankan.
        setCode("");
        const refused = error instanceof ApiError && (error.locked || error.status === 403);
        const field = refused ? "code" : null;
        setProblem({ field, text: problemText(error) });
      } else failedAfterClose(error);
    }
  };
  const field: FieldProps = (name) => ({
    name,
    readOnly: busy,
    "aria-invalid": problem?.field === name,
    "aria-describedby": problem?.field === name ? errorId : undefined,
  });

  const held = busy && hold === true;
  return (
    <Dialog
      title={title}
      onClose={onClose}
      hold={held}
      actions={
        <>
          <button
            type="button"
            className="btn"
            aria-disabled={held}
            onClick={() => held || onClose()}
          >
            {busy && !held ? "Tutup" : "Batal"}
          </button>
          <button
            type="submit"
            form={formId}
            className={danger ? "btn risk fill" : "btn go"}
            aria-disabled={busy || !ready}
          >
            {busy && <Spinner />}
            {busy ? busyAction : action}
          </button>
        </>
      }
    >
      {text && <p className="dim">{text}</p>}
      <form id={formId} ref={form} onSubmit={submit} onInput={() => setProblem(null)} noValidate>
        {children?.(field)}
        {needsCode && (
          <Field label="Kode 2FA" hint="6 angka dari aplikasi autentikator Anda.">
            <CodeInput value={code} onChange={setCode} {...field("code")} />
          </Field>
        )}
        <p className="err" role="alert" id={errorId}>
          {problem?.text}
        </p>
        {busyText && (
          <p className="dim busy" role="status">
            {busy && busyText}
          </p>
        )}
      </form>
    </Dialog>
  );
}
