import { useCallback, useEffect, useRef, useState } from "react";
import { errorText } from "../../api";

/**
 * Muat data sekarang, lalu tiap `everyMs` selama halaman terlihat (null = sekali saja). Jawaban yang tiba setelah
 * halaman ditinggalkan atau `load` berganti diabaikan. `load` harus stabil (useCallback).
 */
export function useLive<T>(load: () => Promise<T>, everyMs: number | null) {
  const [state, setState] = useState<{ data: T | null; error: string | null; loading: boolean }>({
    data: null,
    error: null,
    loading: true,
  });
  const run = useRef<() => void>(() => {});

  useEffect(() => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    /** Hanya jawaban giliran terakhir yang dipakai; -1 = sudah ditinggalkan. */
    let turn = 0;
    const refresh = async () => {
      clearTimeout(timer);
      turn += 1;
      const mine = turn;
      setState((old) => ({ ...old, loading: true }));
      let next: { data?: T; error: string | null };
      try {
        next = { data: await load(), error: null };
      } catch (error) {
        next = { error: errorText(error) };
      }
      if (mine !== turn) return;
      setState((old) => ({ ...old, ...next, loading: false }));
      if (everyMs !== null && !document.hidden) timer = setTimeout(refresh, everyMs);
    };
    const visible = () => {
      if (document.hidden) clearTimeout(timer);
      else if (everyMs !== null) void refresh();
    };
    run.current = () => void refresh();
    void refresh();
    document.addEventListener("visibilitychange", visible);
    return () => {
      turn = -1;
      clearTimeout(timer);
      run.current = () => {};
      document.removeEventListener("visibilitychange", visible);
    };
  }, [load, everyMs]);

  const reload = useCallback(() => run.current(), []);
  return { ...state, reload };
}
