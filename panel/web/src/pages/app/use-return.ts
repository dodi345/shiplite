import { useEffect, useRef } from "react";

/** Runs `run` when the user comes back to this window, for what is repaired in another tab, while `active`. */
export function useOnReturn(active: boolean, run: () => void) {
  const latest = useRef(run);
  useEffect(() => {
    latest.current = run;
  });
  useEffect(() => {
    if (!active) return;
    const back = () => latest.current();
    window.addEventListener("focus", back);
    return () => window.removeEventListener("focus", back);
  }, [active]);
}
