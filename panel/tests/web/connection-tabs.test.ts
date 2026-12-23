import { expect, it } from "vitest";
import type { Connections } from "../../web/src/api";
import {
  CONNECTION_TABS,
  connectionTab,
  tabsNeedingAttention,
} from "../../web/src/lib/connection-tabs";

const LINKED = { problem: null, lastTest: null };
const FAILED = { at: "2026-12-23T00:00:00.000Z", ok: false };
const all = (state: string, change: object = {}) =>
  ({
    ...Object.fromEntries(
      ["github", "cloudflare", "storage", "telegram", "discord", "healthchecks", "access"].map(
        (kind) => [kind, { ...LINKED, state }],
      ),
    ),
    steps: { closed: false, skipped: [] },
    ...change,
  }) as unknown as Connections;

it("every tab has its own address, and other addresses are no tab", () => {
  expect(connectionTab(undefined)).toBe("repositories");
  for (const { tab, to } of CONNECTION_TABS.slice(1))
    expect(connectionTab(to.split("/").at(-1))).toBe(tab);
  for (const part of ["github", "cloudflare", "storage", "constructor", ""])
    expect(connectionTab(part)).toBeNull();
});

it("a connection that works or was never set up needs no attention", () => {
  expect(tabsNeedingAttention(all("ok"))).toEqual([]);
  expect(tabsNeedingAttention(all("none"))).toEqual([]);
});

it("a connection that does not work marks only its own tab", () => {
  const broken = { ...LINKED, state: "broken", problem: "Token ditolak" };
  expect(tabsNeedingAttention(all("ok", { github: broken }))).toEqual(["repositories"]);
  expect(tabsNeedingAttention(all("ok", { cloudflare: broken }))).toEqual(["domains"]);
  expect(tabsNeedingAttention(all("ok", { storage: broken }))).toEqual(["backups"]);
  expect(tabsNeedingAttention(all("ok", { healthchecks: broken }))).toEqual(["notifications"]);
  expect(tabsNeedingAttention(all("none", { telegram: { ...LINKED, state: "no-chat" } }))).toEqual([
    "notifications",
  ]);
  const failed = { ...LINKED, lastTest: FAILED };
  expect(tabsNeedingAttention(all("ok", { discord: { ...failed, state: "ok" } }))).toEqual([
    "notifications",
  ]);
  // Disconnected after a failed test: nothing is wrong any more.
  expect(tabsNeedingAttention(all("ok", { discord: { ...failed, state: "none" } }))).toEqual([]);
});
