import {
  createContext,
  type ReactNode,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";
import { IconAlert, IconCross, IconDash, IconSpinner, IconTick } from "./icons";
import { isDialogOpen, subscribeDialog } from "./lib/dialog-open";

// Notifikasi singkat di tengah bawah untuk hasil aksi (mulai ulang, variabel, pesan uji).
// Hilang sendiri (berhenti selama kursor di atasnya), bisa ditutup, maks. 4 sekaligus.
// Selama dialog terbuka notifikasi menunggu, dan waktunya baru berjalan setelah dialog ditutup.
// "loading" tidak hilang sendiri; ganti isinya dengan update() saat aksi selesai.

export type ToastTone = "ok" | "bad" | "warn" | "info" | "loading";
export type ToastInput = { tone: ToastTone; title: string; description?: string };
type Toast = ToastInput & { id: number; version: number };

type ToastApi = {
  show: (toast: ToastInput) => number;
  /** Ganti isi notifikasi (mis. "Memulai ulang…" menjadi "Berhasil"); muncul lagi jika sudah ditutup. */
  update: (id: number, toast: ToastInput) => void;
  dismiss: (id: number) => void;
};

const DURATION: Record<ToastTone, number | null> = {
  ok: 5_000,
  info: 5_000,
  warn: 8_000,
  bad: 10_000,
  loading: null,
};
const MAX_TOASTS = 4;

const TONE_ICON: Record<ToastTone, ReactNode> = {
  ok: <IconTick />,
  bad: <IconCross />,
  warn: <IconAlert />,
  info: <IconDash />,
  loading: <IconSpinner className="turn" />,
};

const ToastContext = createContext<ToastApi | null>(null);

export function ToastProvider({ children }: { children: ReactNode }) {
  const [toasts, setToasts] = useState<Toast[]>([]);
  const nextId = useRef(1);
  const waiting = useSyncExternalStore(subscribeDialog, isDialogOpen);

  const show = useCallback((toast: ToastInput) => {
    const id = nextId.current++;
    setToasts((current) => [...current.slice(-(MAX_TOASTS - 1)), { ...toast, id, version: 0 }]);
    return id;
  }, []);

  const update = useCallback((id: number, toast: ToastInput) => {
    setToasts((current) =>
      current.some((t) => t.id === id)
        ? current.map((t) => (t.id === id ? { ...toast, id, version: t.version + 1 } : t))
        : [...current.slice(-(MAX_TOASTS - 1)), { ...toast, id, version: 0 }],
    );
  }, []);

  const dismiss = useCallback((id: number) => {
    setToasts((current) => current.filter((t) => t.id !== id));
  }, []);

  const api = useMemo(() => ({ show, update, dismiss }), [show, update, dismiss]);

  return (
    <ToastContext.Provider value={api}>
      {children}
      <section className="toaster" aria-label="Notifikasi">
        {!waiting &&
          toasts.map((toast) => <ToastItem key={toast.id} toast={toast} dismiss={dismiss} />)}
      </section>
    </ToastContext.Provider>
  );
}

function ToastItem({ toast, dismiss }: { toast: Toast; dismiss: (id: number) => void }) {
  const [paused, setPaused] = useState(false);
  const duration = DURATION[toast.tone];
  const { id, version } = toast;

  // Timer mulai ulang setiap isi berganti (version) atau setelah kursor/fokus keluar.
  // biome-ignore lint/correctness/useExhaustiveDependencies: version = isi notifikasi berganti
  useEffect(() => {
    if (duration === null || paused) return;
    const timer = setTimeout(() => dismiss(id), duration);
    return () => clearTimeout(timer);
  }, [duration, paused, id, version, dismiss]);

  // Jeda selama kursor atau fokus keyboard ada di notifikasi (fitur tambahan, bukan aksi).
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const element = ref.current;
    if (!element) return;
    const pause = () => setPaused(true);
    const resume = () => setPaused(false);
    const events: [string, () => void][] = [
      ["mouseenter", pause],
      ["mouseleave", resume],
      ["focusin", pause],
      ["focusout", resume],
    ];
    for (const [name, handler] of events) element.addEventListener(name, handler);
    return () => {
      for (const [name, handler] of events) element.removeEventListener(name, handler);
    };
  }, []);

  const urgent = toast.tone === "bad";
  return (
    <div
      ref={ref}
      className={`toast ${toast.tone}`}
      role={urgent ? "alert" : "status"}
      aria-live={urgent ? "assertive" : "polite"}
    >
      <span className="toast-icon">{TONE_ICON[toast.tone]}</span>
      <span>
        <span className="toast-title">{toast.title}</span>
        {toast.description && <span className="toast-desc">{toast.description}</span>}
      </span>
      {/* Seluruh notifikasi bisa diklik untuk menutup (tombol transparan menutupi isinya). */}
      <button
        type="button"
        className="toast-dismiss"
        aria-label="Tutup notifikasi"
        onClick={() => dismiss(id)}
      />
    </div>
  );
}

export function useToast(): ToastApi {
  const api = useContext(ToastContext);
  if (!api) throw new Error("useToast di luar ToastProvider");
  return api;
}

/**
 * Jalankan aksi dengan notifikasi "sedang berjalan" yang berganti jadi berhasil/gagal.
 * Mengembalikan true kalau berhasil.
 */
export async function withToast(
  toast: ToastApi,
  messages: { loading: string; success: string; failure: string },
  action: () => Promise<unknown>,
): Promise<boolean> {
  const id = toast.show({ tone: "loading", title: messages.loading });
  try {
    await action();
    toast.update(id, { tone: "ok", title: messages.success });
    return true;
  } catch (err) {
    toast.update(id, {
      tone: "bad",
      title: messages.failure,
      description: err instanceof Error ? err.message : "Terjadi kesalahan",
    });
    return false;
  }
}
