import { draftScope, repoPath } from "./draft";

// The apps chosen from one repository, added one after another. Only until the tab is closed: an app that is registered
// is continued from its own page, and the rest can be chosen again.

export type GroupItem = {
  /** "" = the root. */
  folder: string;
  name: string;
  /** Proposed for the form; empty = each app gets a domain of its own. */
  domain: string;
  paths: string[];
  separate: boolean;
  /** Folder of a static frontend that this app builds and serves itself. */
  serves: string | null;
  /** The name it was registered with; null = not yet. */
  app: string | null;
};
export type Group = { repo: number; items: GroupItem[] };

const keyOf = () => `panel-new-group:${draftScope()}`;

export function startGroup(group: Group): void {
  try {
    sessionStorage.setItem(keyOf(), JSON.stringify(group));
  } catch {
    // Storage is blocked: the proposals are lost, but every app can still be added by itself.
  }
}

export function endGroup(): void {
  try {
    sessionStorage.removeItem(keyOf());
  } catch {
    // Nothing is stored.
  }
}

const isItem = (item: GroupItem) =>
  [item.folder, item.name, item.domain].every((text) => typeof text === "string") &&
  Array.isArray(item.paths) &&
  item.paths.every((path) => typeof path === "string") &&
  typeof item.separate === "boolean" &&
  [item.serves, item.app].every((text) => text === null || typeof text === "string");

/** The chosen apps of this repository; null = none were chosen in this tab. */
export function readGroup(repo: number): Group | null {
  try {
    const group = JSON.parse(sessionStorage.getItem(keyOf()) ?? "null") as Group | null;
    if (group?.repo !== repo || !Array.isArray(group.items) || !group.items.every(isItem))
      return null;
    return group;
  } catch {
    return null;
  }
}

export function markRegistered(repo: number, folder: string, app: string): void {
  const group = readGroup(repo);
  if (group === null) return;
  const items = group.items.map((item) => (item.folder === folder ? { ...item, app } : item));
  startGroup({ repo, items });
}

/** The next app to add; null = all of them are registered. */
export const nextInGroup = (repo: number): GroupItem | null =>
  readGroup(repo)?.items.find(({ app }) => app === null) ?? null;

/** Its place among several apps, counted from 1. */
export function placeInGroup(
  repo: number,
  match: (item: GroupItem) => boolean,
): { at: number; of: number } | null {
  const items = readGroup(repo)?.items ?? [];
  const at = items.findIndex(match);
  return at < 0 || items.length < 2 ? null : { at: at + 1, of: items.length };
}

export const itemPath = (repo: number, { folder }: Pick<GroupItem, "folder">) =>
  `${repoPath(repo)}&folder=${encodeURIComponent(folder || ".")}`;
