import type { Session, SpaceName } from "../api";

// Which space this tab shows, and the menu that goes with the role. A server with one space looks as it did in 0.5: no
// entry, no switcher, and the word "Ruang" nowhere.

export type MenuItem = {
  to: string;
  label: string;
  /** main = the active space; server = for managers; own = what a member has besides their space. */
  group: "main" | "server" | "own";
};
type Entry = Omit<MenuItem, "group">;

const SPACE_PAGES: Entry[] = [
  { to: "/", label: "Aplikasi" },
  { to: "/domains", label: "Domain" },
  { to: "/databases", label: "Database" },
  { to: "/backups", label: "Cadangan" },
  { to: "/activity", label: "Aktivitas" },
];
const CONNECTIONS: Entry = {
  to: "/connections",
  label: "Sambungan",
};
const USAGE: Entry = { to: "/usage", label: "Pemakaian" };
const SPACES: Entry = { to: "/spaces", label: "Ruang" };
const SERVER: Entry[] = [
  { to: "/server", label: "Kondisi server" },
  { to: "/runtimes", label: "Runtime" },
];
const SETTINGS: Entry = {
  to: "/settings",
  label: "Pengaturan",
};
const ACCOUNT: Entry = { to: "/settings", label: "Akun" };
const GUIDE: Entry = { to: "/guide", label: "Panduan" };

const inGroup = (group: MenuItem["group"], entries: Entry[]): MenuItem[] =>
  entries.map((entry) => ({ ...entry, group }));

/** Entries in the order they are shown. */
export function menuFor({
  role,
  shared,
  spaces,
}: Pick<Session, "role" | "shared" | "spaces">): MenuItem[] {
  if (role === "manager" && !shared)
    return [
      ...inGroup("main", SPACE_PAGES),
      ...inGroup("server", [...SERVER, CONNECTIONS, SETTINGS, GUIDE]),
    ];
  // Connections and usage are of the active space, so they stand with its pages.
  const main = spaces.length > 0 ? [...SPACE_PAGES, CONNECTIONS, USAGE] : [];
  return [
    ...inGroup("main", main),
    ...(role === "manager"
      ? inGroup("server", [SPACES, ...SERVER, SETTINGS, GUIDE])
      : inGroup("own", [ACCOUNT, GUIDE])),
  ];
}

// ---- The active space -----------------------------------------------------------------------

const KEY = "shiplite:space";
const MAIN_SPACE = "main";
type Store = Pick<Storage, "getItem" | "setItem">;

/** `tab` keeps the choice of this tab, `browser` the last choice for a new tab. Functions: reading them may throw. */
export function spaceMemory(tab: () => Store, browser: () => Store) {
  let current: string | null = null;
  const read = (store: () => Store): string | null => {
    try {
      return store().getItem(KEY);
    } catch {
      return null;
    }
  };
  const write = (store: () => Store, id: string) => {
    try {
      store().setItem(KEY, id);
    } catch {
      // Blocked by the browser: the choice lasts as long as the page.
    }
  };
  return {
    /** The space to show; null = the user has none. */
    choose(spaces: Pick<SpaceName, "id">[]): string | null {
      const wanted = [current, read(tab), read(browser)];
      const found = wanted.find((id) => spaces.some((space) => space.id === id));
      current = found ?? spaces[0]?.id ?? null;
      if (current !== null) write(tab, current);
      return current;
    },
    /** The user chose this space. */
    keep(id: string): void {
      current = id;
      write(tab, id);
      write(browser, id);
    },
  };
}

/** The space to switch to for an app that was opened by its address; null = stay. */
export function spaceToOpen(
  ofApp: string | null | undefined,
  active: string | null,
  own: Pick<SpaceName, "id">[],
): string | null {
  // The panel app is in no space; it is listed in the main one.
  const wanted = ofApp === "panel" ? MAIN_SPACE : ofApp;
  if (!wanted || wanted === active) return null;
  return own.some(({ id }) => id === wanted) ? wanted : null;
}

/**
 * Read whose app was opened by its address, and `show` that space if it is another one of the user. Returns what to call
 * on leaving: an answer after that changes nothing.
 */
export function followApp(
  read: () => Promise<{ space?: string | null }>,
  active: string | null,
  own: Pick<SpaceName, "id">[],
  show: (id: string) => void,
): () => void {
  let here = true;
  read().then(
    (app) => {
      const wanted = here ? spaceToOpen(app.space, active, own) : null;
      if (wanted !== null) show(wanted);
    },
    // The page shows why the app cannot be opened.
    () => {},
  );
  return () => {
    here = false;
  };
}

/** Name of the active space if the same user is no longer in it; null = still there, or there was none. */
export function spaceLeft(
  before: Pick<Session, "username" | "spaces"> | null,
  active: string | null,
  now: Pick<Session, "username" | "spaces">,
): string | null {
  if (before?.username !== now.username || now.spaces.some(({ id }) => id === active)) return null;
  return before.spaces.find(({ id }) => id === active)?.name ?? null;
}

/** The user `by` is giving up a space themselves. `title` null = the page says it, not a toast. */
export type ExpectedLoss = { by: string; space: string; title: string | null };

/** What was kept for losing this space with this account; null = the loss comes from someone else. */
export const ownLoss = (
  expected: ExpectedLoss | null,
  username: string,
  space: string | null,
): ExpectedLoss | null => (expected?.by === username && expected.space === space ? expected : null);

/** Where to go when the space changes while this address is open; null = the page also exists in the other space. */
export function placeAfterSwitch(address: string): string | null {
  const { pathname, searchParams } = new URL(address, "http://panel");
  const [, section, name] = pathname.split("/");
  if (section === "apps") return name === "new" && !searchParams.has("app") ? "/apps/new" : "/";
  if (section === "backups" && name) return "/";
  if (section === "databases" && name) return "/databases";
  if (section === "activity" && searchParams.has("job")) return pathname;
  return null;
}
