import { getSpaces, type SpaceList } from "../../api";
import { useJobsEnded } from "../../ui/jobs";
import { useLive } from "../app/use-live";

const EVERY_MS = 15_000;

/** `at` = when it was asked, for the share of the CPU. */
export type Listed = SpaceList & { at: number };
const load = async (): Promise<Listed> => ({ ...(await getSpaces()), at: Date.now() });

/** All spaces of the server; read again when a process ends, such as freezing. */
export function useSpaces() {
  const live = useLive(load, EVERY_MS);
  useJobsEnded(live.reload);
  return live;
}
