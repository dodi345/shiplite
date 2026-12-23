import { useCallback, useRef, useState } from "react";
import { type Inspection, inspectRepo } from "../../api";
import { keepLast } from "../../lib/keep-last";
import { useSession } from "../../session";
import { useLive } from "../app/use-live";

/** So that moving between steps does not read the whole repository again. */
const last = keepLast<Inspection>(10 * 60_000);

/**
 * The engine's proposal for a repository; null id = nothing to ask. `reload` always asks GitHub again. `forget` is for
 * when the repository is known to have changed: the old answer is gone at once, and a new one is read.
 */
export function useInspection(id: number | null) {
  const { session, space } = useSession();
  // Each space reaches GitHub with its own App.
  const key = JSON.stringify([session.username, space?.id, id]);
  const fresh = useRef(false);
  const [round, setRound] = useState(0);
  const load = useCallback(async () => {
    if (id === null) return null;
    const known = last.get(key);
    if (known && !fresh.current) return { round, inspection: known };
    fresh.current = false;
    const inspection = await inspectRepo(id);
    last.put(key, inspection);
    return { round, inspection };
  }, [id, key, round]);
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
      last.clear();
      setRound((old) => old + 1);
    }, []),
  };
}
export type InspectionState = ReturnType<typeof useInspection>;
