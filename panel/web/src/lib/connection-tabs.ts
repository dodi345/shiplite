import type { AccountKind, Connections } from "../api";
import { connectionWords } from "./connection-words";

// The Sambungan page shows one kind of connection at a time. A tab says so when something in it needs attention, because
// the others are out of sight.

export type ConnectionTab = "repositories" | "domains" | "backups" | "notifications";

export const CONNECTION_TABS: { tab: ConnectionTab; to: string; label: string }[] = [
  { tab: "repositories", to: "/connections", label: "Repositori" },
  { tab: "domains", to: "/connections/domains", label: "Domain" },
  { tab: "backups", to: "/connections/backups", label: "Cadangan" },
  { tab: "notifications", to: "/connections/notifications", label: "Notifikasi" },
];

/** The last part of the address; undefined = the first tab, null = not a tab. */
export function connectionTab(part: string | undefined): ConnectionTab | null {
  const to = part === undefined ? "/connections" : `/connections/${part}`;
  return CONNECTION_TABS.find((entry) => entry.to === to)?.tab ?? null;
}

const account = (data: Connections, kind: AccountKind | "access") =>
  ["warn", "bad"].includes(connectionWords(kind, data[kind]).status);

/** Tabs with a connection that was set up but does not work. One that was never set up is no problem. */
export function tabsNeedingAttention(data: Connections): ConnectionTab[] {
  const { telegram, discord, healthchecks } = data;
  const failed = [telegram, discord].some(
    ({ state, lastTest }) => state !== "none" && lastTest?.ok === false,
  );
  const needs: Record<ConnectionTab, boolean> = {
    repositories: account(data, "github"),
    domains: account(data, "cloudflare") || account(data, "access"),
    backups: account(data, "storage"),
    notifications: failed || telegram.state === "no-chat" || healthchecks.state === "broken",
  };
  return CONNECTION_TABS.map(({ tab }) => tab).filter((tab) => needs[tab]);
}
