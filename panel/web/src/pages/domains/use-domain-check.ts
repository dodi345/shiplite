import { useCallback, useEffect, useRef, useState } from "react";
import { checkDomain, type DomainCheck, errorText } from "../../api";
import { checkSettled } from "../../lib/dns-words";

const REPEAT_MS = 15_000;

/**
 * Checks the record of one manual domain: when `open`, then every 15 seconds while it is open, the page is visible and
 * there is still something to wait for. A failure stops the automatic checks. Closing keeps the result and the time of
 * the next check, so opening again never checks earlier than planned. `check` = check now.
 */
export function useDomainCheck(domain: string, deployed: boolean, open = true) {
  const [state, setState] = useState<{
    result: DomainCheck | null;
    error: string | null;
    checking: boolean;
  }>({ result: null, error: null, checking: true });
  const isOpen = useRef(open);
  const run = useRef({ check: () => {}, opened: () => {} });

  useEffect(() => {
    isOpen.current = open;
    run.current.opened();
  }, [open]);

  useEffect(() => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    let alive = true;
    let busy = false;
    let done = false;
    let nextAt = 0;
    const check = async () => {
      if (busy) return;
      busy = true;
      clearTimeout(timer);
      setState((old) => ({ ...old, checking: true }));
      try {
        const result = await checkDomain(domain);
        if (!alive) return;
        done = checkSettled(result, deployed);
        setState({ result, error: null, checking: false });
      } catch (error) {
        if (!alive) return;
        done = true;
        setState((old) => ({ ...old, error: errorText(error), checking: false }));
      }
      busy = false;
      nextAt = Date.now() + REPEAT_MS;
      plan();
    };
    /** Coming back to the tab never checks earlier than planned. */
    const plan = () => {
      clearTimeout(timer);
      if (alive && isOpen.current && !busy && !done && !document.hidden)
        timer = setTimeout(check, Math.max(0, nextAt - Date.now()));
    };
    run.current = {
      check: () => void check(),
      opened: () => {
        // A finished or failed check is repeated once if it is no longer recent.
        if (isOpen.current && Date.now() >= nextAt) done = false;
        plan();
      },
    };
    plan();
    document.addEventListener("visibilitychange", plan);
    return () => {
      alive = false;
      clearTimeout(timer);
      run.current = { check: () => {}, opened: () => {} };
      document.removeEventListener("visibilitychange", plan);
    };
  }, [domain, deployed]);

  const check = useCallback(() => run.current.check(), []);
  const waiting = state.result !== null && !checkSettled(state.result, deployed);
  return { ...state, check, repeating: waiting && state.error === null };
}
