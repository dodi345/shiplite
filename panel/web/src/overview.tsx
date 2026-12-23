import { createContext, type ReactNode, useContext } from "react";
import type { Overview } from "./api";
import { useRemote } from "./chart";
import { useSession } from "./session";

// Data overview dipakai bersama kerangka halaman (jumlah peringatan) dan halaman yang menampilkan aplikasi:
// satu permintaan tiap 15 detik untuk semuanya.

type OverviewState = ReturnType<typeof useRemote<Overview>>;

const OverviewContext = createContext<OverviewState | null>(null);

export function OverviewProvider({ children }: { children: ReactNode }) {
  const { space } = useSession();
  // Without a space there is nothing to show; the server would refuse.
  const state = useRemote<Overview>(space === null ? null : "/api/overview", 15_000);
  return <OverviewContext.Provider value={state}>{children}</OverviewContext.Provider>;
}

export function useOverview(): OverviewState {
  const state = useContext(OverviewContext);
  if (!state) throw new Error("useOverview di luar OverviewProvider");
  return state;
}
