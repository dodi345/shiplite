import { createContext, type ReactNode, useContext, useMemo } from "react";
import type { Session, SpaceName } from "./api";
import { ownDrafts } from "./pages/new-app/draft";

// Who is signed in, and the space this tab shows. Everything below it is mounted again when the space changes (main.tsx),
// so an answer for the old space cannot reach the new view.

type SessionState = {
  session: Session;
  /** null = the user is in no space. */
  space: SpaceName | null;
  /** Show another space of the user; the caller decides about the address. */
  switchSpace: (id: string) => void;
};
const SessionContext = createContext<SessionState | null>(null);

export function SessionProvider({
  session,
  active,
  onSwitch,
  children,
}: {
  session: Session;
  active: string | null;
  onSwitch: (id: string) => void;
  children: ReactNode;
}) {
  // Before anything below reads a draft, which can be in its first render.
  ownDrafts({ username: session.username, shared: session.shared, space: active });
  const value = useMemo(
    () => ({
      session,
      space: session.spaces.find(({ id }) => id === active) ?? null,
      switchSpace: onSwitch,
    }),
    [session, active, onSwitch],
  );
  return <SessionContext.Provider value={value}>{children}</SessionContext.Provider>;
}

export function useSession(): SessionState {
  const state = useContext(SessionContext);
  if (!state) throw new Error("useSession outside SessionProvider");
  return state;
}
