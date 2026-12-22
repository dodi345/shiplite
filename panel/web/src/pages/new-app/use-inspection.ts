import { useCallback, useRef, useState } from "react";
import { type Inspection, inspectRepo } from "../../api";
import { useLive } from "../app/use-live";

const KEPT_MS = 10 * 60_000;
/** The last answer, so that moving between steps does not read the whole repository again. */
let last: { at: number; inspection: Inspection } | null = null;

/**
 * The engine's proposal for a repository; null id = nothing to ask. `reload` always asks GitHub again. `forget` is for
 * when the repository is known to have changed: the old answer is gone at once, and a new one is read.
 */
export function useInspection(id: number | null) {
  const fresh = useRef(false);
  const [round, setRound] = useState(0);
  const load = useCallback(async () => {
    if (id === null) return null;
    const known = last?.inspection.repo.id === id && Date.now() - last.at < KEPT_MS ? last : null;
    if (known && !fresh.current) return { round, inspection: known.inspection };
    fresh.current = false;
    const inspection = await inspectRepo(id);
    last = { at: Date.now(), inspection };
    return { round, inspection };
  }, [id, round]);
  const { data, error, loading, reload } = useLive(load, null);
  return {
    /** Never the answer for another repository, or from before `forget`. */
    inspection: data?.round === round && data.inspection.repo.id === id ? data.inspection : null,
    error,
    loading,
    reload: () => {
      fresh.current = true;
      reload();
    },
    forget: useCallback(() => {
      last = null;
      setRound((old) => old + 1);
    }, []),
  };
}
export type InspectionState = ReturnType<typeof useInspection>;
