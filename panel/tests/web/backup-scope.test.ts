import { createElement, type ReactElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { MemoryRouter } from "react-router";
import { expect, it } from "vitest";
import type { BackupResult, Session } from "../../web/src/api";
import { leftOut } from "../../web/src/lib/backup-scope";
import { OverviewProvider } from "../../web/src/overview";
import { AppFiles } from "../../web/src/pages/AppBackups";
import { type Configured, LastResult } from "../../web/src/pages/Backups";
import { SessionProvider } from "../../web/src/session";

type AppBackup = Configured["apps"][number];
const DONE: BackupResult = {
  at: "2026-12-23T20:00:00Z",
  ok: true,
  key: null,
  bytes: 10,
  warnings: [],
  error: null,
  lastSuccessAt: "2026-12-23T20:00:00Z",
};
const app = (extra: Partial<AppBackup> = {}): AppBackup => ({
  name: "toko",
  planned: true,
  reason: null,
  last: DONE,
  unlisted: [],
  ...extra,
});
const session: Session = {
  username: "budi",
  cfEmail: null,
  entry: "domain",
  role: "manager",
  spaces: [],
  shared: false,
  doorWarning: null,
  notice: null,
};
const read = (element: ReactElement) =>
  renderToStaticMarkup(
    createElement(
      MemoryRouter,
      null,
      createElement(SessionProvider, {
        session,
        active: null,
        onSwitch: () => {},
        // biome-ignore lint/correctness/noChildrenProp: a .ts file has no JSX
        children: createElement(OverviewProvider, { children: element }),
      }),
    ),
  ).replace(/<[^>]+>/g, " ");

const SENTENCE =
  "Folder uploads dan data tidak ikut dicadangkan. Tambahkan ke backup di deploy.json, lalu lakukan deployment.";

it("names the folders with data that are not backed up, and what to do", () => {
  expect(leftOut({ unlisted: ["uploads", "data"] })).toBe(SENTENCE);
  expect(leftOut({ unlisted: ["storage"] })).toMatch(/^Folder storage tidak ikut dicadangkan\./);
  expect(leftOut({ unlisted: [] })).toBeNull();
  // An engine of before 0.6.1 does not say.
  expect(leftOut({})).toBeNull();
});

it("the list and the page of the app say it beside the state, and nothing when all is well", () => {
  const list = (backup: AppBackup) => read(createElement(LastResult, { backup, app: undefined }));
  const page = (backup: AppBackup) =>
    read(
      createElement(AppFiles, {
        name: "toko",
        status: { configured: true, apps: [backup] } as unknown as Configured,
      }),
    );
  for (const show of [list, page]) {
    expect(show(app({ unlisted: ["uploads", "data"] }))).toContain(SENTENCE);
    expect(show(app())).not.toContain("tidak ikut");
    expect(show(app({ unlisted: undefined }))).not.toContain("tidak ikut");
  }
  expect(list(app({ unlisted: ["uploads"], last: null }))).toContain("tidak ikut");
  // Without any backup the page already says why, and how to change that.
  const none = app({ planned: false, reason: "no-backup", last: null, unlisted: ["uploads"] });
  expect(list(none)).not.toContain("tidak ikut");
  expect(list(none)).toContain("Isi kolom backup di deploy.json");
  expect(page(none)).not.toContain("tidak ikut");
});

it("the panel does not ask for its own uploads: they are only kept until an import", () => {
  expect(leftOut({ name: "panel", unlisted: ["uploads"] })).toBeNull();
  expect(leftOut({ name: "toko", unlisted: ["uploads"] })).toMatch(/^Folder uploads /);
});
