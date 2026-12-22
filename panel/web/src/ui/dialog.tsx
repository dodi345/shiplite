import {
  createContext,
  type FormEvent,
  type ReactNode,
  useCallback,
  useContext,
  useEffect,
  useId,
  useLayoutEffect,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";
import { useLocation } from "react-router";
import { ApiError, errorText, unlockApp } from "../api";
import { IconClose } from "../icons";
import { ActionProblem } from "../lib/action-problem";
import { setDialogOpen } from "../lib/dialog-open";
import * as unlocks from "../lib/unlock";
import { useToast } from "../toast";
import { CodeInput, Field, Spinner } from "./controls";
import { problemText } from "./jobs";

// Satu dialog pada satu waktu: membuka yang kedua menutup yang pertama. Di HP muncul dari bawah.

/** Dialog yang sedang terbuka dan elemen yang mendapat fokus lagi setelah ditutup. */
let current: { origin: Element | null; close: () => void } | null = null;

const TYPED = "textarea, input:not([type=checkbox]):not([type=radio])";

/** Keyboard HP menutupi bagian bawah layar tanpa mengubah tinggi halaman: angkat dialog sebesar itu. */
function keepAboveKeyboard(dialog: HTMLDialogElement): () => void {
  const view = window.visualViewport;
  if (!view) return () => {};
  const place = () => {
    const covered =
      view.scale > 1.01 ? 0 : Math.max(0, window.innerHeight - view.height - view.offsetTop);
    dialog.style.setProperty("--keyboard", `${Math.round(covered)}px`);
    if (covered > 0 && dialog.contains(document.activeElement))
      document.activeElement?.scrollIntoView({ block: "nearest" });
  };
  place();
  view.addEventListener("resize", place);
  view.addEventListener("scroll", place);
  return () => {
    view.removeEventListener("resize", place);
    view.removeEventListener("scroll", place);
  };
}

/**
 * Ditutup lewat X, tombol di `actions`, Esc, atau klik di luar. Klik di luar diabaikan jika sudah ada isian atau
 * `keepOpen` (misalnya kode yang hanya tampil sekali). Isian: bungkus dengan <form id=…> di `children` dan pasang
 * `form={id}` pada tombol kirim di `actions`. `hold`: tidak dapat ditutup sama sekali, selama permintaan yang jawabannya
 * hanya datang sekali.
 */
export function Dialog({
  title,
  children,
  actions,
  onClose,
  keepOpen,
  hold = false,
}: {
  title: string;
  children: ReactNode;
  actions: ReactNode;
  onClose: () => void;
  keepOpen?: boolean;
  hold?: boolean;
}) {
  const ref = useRef<HTMLDialogElement>(null);
  const titleId = useId();
  const onCloseRef = useRef(onClose);
  /** Isi awal setiap isian, dicatat saat pertama mendapat fokus. */
  const initial = useRef(new WeakMap<Element, string>());
  const pressedOutside = useRef(false);

  useLayoutEffect(() => {
    onCloseRef.current = onClose;
  });

  useLayoutEffect(() => {
    const dialog = ref.current;
    if (!dialog) return;
    const previous = current;
    const me = {
      origin: previous ? previous.origin : document.activeElement,
      close: () => onCloseRef.current(),
    };
    current = me;
    previous?.close();
    const page = document.documentElement;
    // Dialog kedua dibuka sebelum yang pertama hilang: bilah gulirnya sudah tersembunyi, lebarnya tetap yang tadi.
    if (!previous)
      page.style.setProperty("--scrollbar", `${window.innerWidth - page.clientWidth}px`);
    dialog.showModal();
    setDialogOpen(true);
    const stop = keepAboveKeyboard(dialog);
    return () => {
      stop();
      dialog.close(); // Peramban mengembalikan fokus ke elemen sebelumnya.
      if (current !== me) return;
      current = null;
      setDialogOpen(false);
      // Elemen asalnya bisa ikut hilang (baris yang dihapus) atau sedang tidak dapat dipakai.
      requestAnimationFrame(() => {
        if (current !== null || document.activeElement !== document.body) return;
        const back = me.origin instanceof HTMLElement && me.origin.isConnected ? me.origin : null;
        back?.focus();
        if (document.activeElement === document.body) document.querySelector("main")?.focus();
      });
    };
  }, []);

  const leave = () => {
    if (!hold) onClose();
  };
  const typed = () =>
    [...(ref.current?.querySelectorAll<HTMLInputElement>(TYPED) ?? [])].some(
      (field) => initial.current.has(field) && field.value !== initial.current.get(field),
    );

  return (
    <dialog
      ref={ref}
      aria-labelledby={titleId}
      onKeyDown={(event) => {
        // Pada Esc kedua peramban menutup sendiri tanpa menanyakannya lewat `cancel`.
        if (hold && event.key === "Escape") event.preventDefault();
      }}
      onCancel={(event) => {
        event.preventDefault();
        leave();
      }}
      onClose={() => {
        // Peramban dapat menutup sendiri, misalnya pada Esc kedua atau tombol Kembali di HP.
        if (!ref.current || ref.current.open) return;
        if (hold) ref.current.showModal();
        else onClose();
      }}
      onFocus={(event) => {
        const field = event.target as Element as HTMLInputElement;
        if (field.matches(TYPED) && !initial.current.has(field))
          initial.current.set(field, field.value);
      }}
      onPointerDown={(event) => {
        pressedOutside.current = event.target === ref.current;
      }}
      onClick={(event) => {
        // Tekan dan lepas harus sama-sama di luar: memilih teks sampai keluar dialog bukan klik di luar.
        const outside = pressedOutside.current && event.target === ref.current;
        pressedOutside.current = false;
        if (outside && !keepOpen && !typed()) leave();
      }}
    >
      <div className="dlg">
        <h2 id={titleId}>{title}</h2>
        {children}
        <div className="acts">{actions}</div>
        <button
          type="button"
          className="btn icon x"
          aria-label="Tutup"
          aria-disabled={hold}
          onClick={leave}
        >
          <IconClose />
        </button>
      </div>
    </dialog>
  );
}

/**
 * `signal` dibatalkan saat dialognya ditutup atau halamannya ditinggalkan. Jika `run` menunggu sesuatu sebelum
 * permintaan yang mengubah server, bungkus yang ditunggu dengan `unlessClosed`.
 */
export type RunInput = { code: string; signal: AbortSignal };

/** Menunggu `work`, lalu menghentikan `run` jika dialognya sudah ditutup, juga jika `work` gagal. */
export async function unlessClosed<T>(signal: AbortSignal, work: Promise<T>): Promise<T> {
  try {
    const result = await work;
    signal.throwIfAborted();
    return result;
  } catch (error) {
    // Sesi yang berakhir juga menutup dialognya; alasannya sudah tampil di halaman masuk.
    if (!(error instanceof ApiError && error.status === 401)) signal.throwIfAborted();
    throw error;
  }
}

/** Untuk dialog dengan `run`: sinyalnya, dan notifikasi untuk kegagalan setelah dialognya ditutup. */
export function useRunSignal(action: string) {
  const signal = useRef<AbortSignal | null>(null);
  const toast = useToast();
  useEffect(() => {
    const controller = new AbortController();
    signal.current = controller.signal;
    return () => controller.abort();
  }, []);
  const failedAfterClose = (error: unknown) => {
    if (error === signal.current?.reason)
      toast.show({
        tone: "info",
        title: `${action}: dibatalkan`,
        description: "Dialog ditutup sebelum permintaannya dikirim, jadi tidak ada yang berubah.",
      });
    else if (error instanceof ActionProblem && error.unsure)
      toast.show({
        tone: "warn",
        title: `${action}: jawaban server tidak diterima`,
        description: error.message,
      });
    else if (!(error instanceof ApiError && error.status === 401))
      toast.show({ tone: "bad", title: `${action}: gagal`, description: errorText(error) });
  };
  return { signal, failedAfterClose };
}

export type ConfirmOptions = {
  title: string;
  text: string;
  /** Teks tombol; sebutkan persis apa yang terjadi. */
  action: string;
  danger?: boolean;
  /** Pengguna harus mengetik teks ini. */
  typeName?: string;
  /** Minta kode 2FA dan kirim ke `run`. */
  code?: boolean;
  /** Melempar = dialog tetap terbuka dan pesannya ditampilkan. */
  run: (v: RunInput) => Promise<void>;
};
type Ask = ConfirmOptions & { closed?: () => void };

const ConfirmContext = createContext<((request: Ask) => void) | null>(null);

function useAsk(): (request: Ask) => void {
  const ask = useContext(ConfirmContext);
  if (!ask) throw new Error("useConfirm di luar ConfirmProvider");
  return ask;
}

export function useConfirm(): (options: ConfirmOptions) => void {
  return useAsk();
}

/**
 * Bukaan 10 menit untuk Variabel dan Perintah satu aplikasi. `ask` selalu meminta kode dan selesai dengan true jika
 * terbuka, false jika dibatalkan: `if (!unlocked && !(await ask())) return;`
 */
export function useUnlock(app: string): { unlocked: boolean; ask: () => Promise<boolean> } {
  const open = useAsk();
  const unlocked = useSyncExternalStore(unlocks.subscribe, () => unlocks.isOpen(app));
  const ask = useCallback(
    () =>
      new Promise<boolean>((resolve) =>
        open({
          title: `Buka akses ${app}`,
          text: "Kode ini membuka Variabel dan Perintah aplikasi selama 10 menit.",
          action: "Buka",
          code: true,
          run: async ({ code }) => {
            await unlockApp(app, code);
            resolve(true);
          },
          closed: () => resolve(false),
        }),
      ),
    [app, open],
  );
  return { unlocked, ask };
}

export function ConfirmProvider({ children }: { children: ReactNode }) {
  const [shown, setShown] = useState<{ id: number; request: Ask } | null>(null);
  const live = useRef<{ id: number; request: Ask } | null>(null);
  const nextId = useRef(1);
  const { pathname } = useLocation();

  /** Hanya menutup dialog yang dimaksud: `run` boleh membuka dialog berikutnya. */
  const close = useCallback((id: number) => {
    const entry = live.current;
    if (entry?.id !== id) return;
    live.current = null;
    setShown(null);
    entry.request.closed?.();
  }, []);
  const ask = useCallback(
    (request: Ask) => {
      if (live.current) close(live.current.id);
      live.current = { id: nextId.current++, request };
      setShown(live.current);
    },
    [close],
  );
  // Pindah halaman (misalnya tombol Kembali) menutup dialog milik halaman sebelumnya.
  // biome-ignore lint/correctness/useExhaustiveDependencies: dijalankan ulang tiap pindah halaman
  useEffect(
    () => () => {
      if (live.current) close(live.current.id);
    },
    [pathname, close],
  );

  return (
    <ConfirmContext.Provider value={ask}>
      {children}
      {shown && (
        <ConfirmDialog key={shown.id} request={shown.request} onClose={() => close(shown.id)} />
      )}
    </ConfirmContext.Provider>
  );
}

function ConfirmDialog({ request, onClose }: { request: Ask; onClose: () => void }) {
  const { title, text, action, danger, typeName, code: needsCode, run } = request;
  const formId = useId();
  const errorId = useId();
  const nameInput = useRef<HTMLInputElement>(null);
  const codeInput = useRef<HTMLInputElement>(null);
  /** Dua kiriman dapat tiba sebelum React sempat memasang `busy`. */
  const sending = useRef(false);
  const [name, setName] = useState("");
  const [code, setCode] = useState("");
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<{
    field: "name" | "code" | null;
    text: ReactNode;
  } | null>(null);
  const { signal: closed, failedAfterClose } = useRunSignal(action);

  useEffect(() => {
    if (problem?.field === "name") nameInput.current?.focus();
    if (problem?.field === "code") codeInput.current?.focus();
  }, [problem]);

  const submit = async (event: FormEvent) => {
    event.preventDefault();
    const signal = closed.current;
    if (sending.current || !signal) return;
    if (typeName !== undefined && name.trim() !== typeName)
      return setProblem({ field: "name", text: `Teks harus sama persis: ${typeName}` });
    if (needsCode && code.length !== 6)
      return setProblem({ field: "code", text: "Kode 2FA terdiri dari 6 angka." });
    setProblem(null);
    setBusy(true);
    sending.current = true;
    try {
      await run({ code, signal });
      onClose();
    } catch (error) {
      if (!signal.aborted) {
        // Kode hanya berlaku sekali: kosongkan, isian lain dipertahankan.
        setCode("");
        setBusy(false);
        sending.current = false;
        const field = needsCode && !(error instanceof ActionProblem) ? "code" : null;
        setProblem({ field, text: problemText(error) });
      } else failedAfterClose(error);
    }
  };

  const field = (name: "name" | "code") => ({
    readOnly: busy,
    "aria-invalid": problem?.field === name,
    "aria-describedby": problem?.field === name ? errorId : undefined,
  });

  return (
    <Dialog
      title={title}
      onClose={onClose}
      actions={
        <>
          <button type="button" className="btn" onClick={onClose}>
            Batal
          </button>
          <button
            type="submit"
            form={formId}
            className={danger ? "btn risk fill" : "btn go"}
            aria-disabled={busy}
          >
            {busy && <Spinner />}
            {action}
          </button>
        </>
      }
    >
      <p className="dim">{text}</p>
      <form id={formId} onSubmit={submit} noValidate>
        {typeName !== undefined && (
          <Field
            label={
              <span>
                Ketik <strong>{typeName}</strong> untuk melanjutkan
              </span>
            }
          >
            <input
              ref={nameInput}
              value={name}
              onChange={(event) => setName(event.target.value)}
              autoComplete="off"
              autoCapitalize="none"
              spellCheck={false}
              {...field("name")}
            />
          </Field>
        )}
        {needsCode && (
          <Field label="Kode 2FA" hint="6 angka dari aplikasi autentikator Anda.">
            <CodeInput ref={codeInput} value={code} onChange={setCode} {...field("code")} />
          </Field>
        )}
        <p className="err" role="alert" id={errorId}>
          {problem?.text}
        </p>
      </form>
    </Dialog>
  );
}
