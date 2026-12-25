import { useCallback } from "react";
import { type AppInfo, getBuild } from "../../api";
import { type BuildAnswer, buildWait, isWatched } from "../../lib/deployments";
import { useLive } from "./use-live";

/**
 * The latest build at GitHub while a page of the app is open; null = not known, or not asked. The server writes down
 * what it finds, so the app itself tells the same a little later. It is asked again at once when `event` changes.
 */
export function useBuildWatch(
  app: AppInfo | null,
  frozen: boolean,
  event?: string,
): BuildAnswer | null {
  const name = isWatched(app, frozen) ? app.name : null;
  // biome-ignore lint/correctness/useExhaustiveDependencies: a new event asks again
  const load = useCallback(
    async (): Promise<BuildAnswer | null> => (name === null ? null : getBuild(name)),
    [name, event],
  );
  return useLive<BuildAnswer | null>(load, buildWait).data;
}
