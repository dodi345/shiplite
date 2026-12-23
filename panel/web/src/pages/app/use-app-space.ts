import { useEffect } from "react";
import { getApp } from "../../api";
import { followApp } from "../../lib/space";
import { useOverview } from "../../overview";
import { useSession } from "../../session";

/**
 * An app opened by its address (a link in a message, the Back button) may be of another space of the user: show that
 * space. The page itself may already ask for the app; the server answers for every space of the user.
 */
export function useAppSpace(name: string | null): void {
  const { session, space, switchSpace } = useSession();
  const { spaces } = session;
  const active = space?.id ?? null;
  const { data } = useOverview();
  const listed = data?.apps.some((app) => app.name === name);
  // undefined = the list is still being read, true = the app is here.
  const elsewhere = name !== null && spaces.length > 1 && listed === false;
  useEffect(() => {
    if (!elsewhere || name === null) return;
    return followApp(() => getApp(name), active, spaces, switchSpace);
  }, [elsewhere, name, active, spaces, switchSpace]);
}
