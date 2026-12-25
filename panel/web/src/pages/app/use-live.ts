import { useCallback, useEffect, useRef, useState } from "react";
import { errorText } from "../../api";

/**
 * Muat data sekarang, lalu tiap `everyMs` selama halaman terlihat (null = sekali saja). Jawaban yang tiba setelah
 * halaman ditinggalkan atau `load` berganti diabaikan. `load` harus stabil (useCallback). `everyMs` can also be a stable
 * function that decides after every answer: `data` is the last one that arrived, `error` = this one failed.
 */
export function useLive<T>(
  load: () => Promise<T>,
  everyMs: number | null | ((data: T | null, error: unknown) => number | null),
) {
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
    let wait = typeof everyMs === "function" ? null : everyMs;
    let last: T | null = null;
    const refresh = async () => {
      clearTimeout(timer);
      turn += 1;
      const mine = turn;
      setState((old) => ({ ...old, loading: true }));
      let next: { data?: T; error: string | null };
      let problem: unknown = null;
      try {
        next = { data: await load(), error: null };
      } catch (error) {
        problem = error;
        next = { error: errorText(error) };
      }
      if (mine !== turn) return;
      if (next.data !== undefined) last = next.data;
      if (typeof everyMs === "function") wait = everyMs(last, problem);
      setState((old) => ({ ...old, ...next, loading: false }));
      if (wait !== null && !document.hidden) timer = setTimeout(refresh, wait);
    };
    const visible = () => {
      if (document.hidden) clearTimeout(timer);
      else if (wait !== null) void refresh();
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
