import { readFileSync } from "node:fs";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { MemoryRouter } from "react-router";
import { describe, expect, it, vi } from "vitest";
import type { Session } from "../../web/src/api";
import { menuFor } from "../../web/src/lib/space";
import { TOPICS } from "../../web/src/pages/guide/topics";
import { SessionProvider } from "../../web/src/session";

// Only the text and links matter here; the copy button needs a browser.
vi.mock("../../web/src/ui/copy", () => ({ CopyButton: () => null }));

const MAIN = { id: "main", name: "Utama", frozen: false };
const TOKO = { id: "s3f9k2", name: "Toko Budi", frozen: false };
const session = (role: Session["role"], shared: boolean): Session => ({
  username: "budi",
  cfEmail: null,
  entry: "ip",
  doorWarning: null,
  notice: null,
  role,
  spaces: [role === "member" ? TOKO : MAIN],
  shared,
});
const ALONE = session("manager", false);
const MANAGER = session("manager", true);
const MEMBER = session("member", true);

const html = (id: string, of: Session = ALONE) =>
  renderToStaticMarkup(
    createElement(
      MemoryRouter,
      null,
      createElement(SessionProvider, {
        session: of,
        active: of.spaces[0]?.id ?? null,
        onSwitch: () => {},
        // biome-ignore lint/correctness/noChildrenProp: a .ts file has no JSX
        children: TOPICS.find((entry) => entry.id === id)?.body,
      }),
    ),
  );
const linksFor = (of: Session) =>
  TOPICS.flatMap(({ id }) =>
    [...html(id, of).matchAll(/href="(\/[^"]*)"/g)].map(([, to]) => to as string),
  );
/** Without markup, as it is read. */
const words = (id: string, of: Session = ALONE) =>
  html(id, of)
    .replace(/<[^>]+>/g, " ")
    .replace(/\s+/g, " ");
/** Where the addresses of pages and tabs are declared. */
const DECLARED = ["main.tsx", "lib/connection-tabs.ts", "pages/Settings.tsx", "pages/Activity.tsx"]
  .map((file) => readFileSync(new URL(`../../web/src/${file}`, import.meta.url), "utf8"))
  .join("\n");
const GUIDE = TOPICS.map(({ id }) => `/guide/${id}`);

it("every topic has its own address, a title, and content", () => {
  expect(new Set(TOPICS.map(({ id }) => id)).size).toBe(TOPICS.length);
  for (const { id, title, text } of TOPICS) {
    expect(id).toMatch(/^[a-z-]+$/);
    expect(title.length).toBeGreaterThan(3);
    expect(text.length).toBeGreaterThan(10);
    expect(html(id)).toContain("<h2");
  }
});

it("links in the guide lead to pages and tabs that exist", () => {
  for (const of of [ALONE, MANAGER, MEMBER]) {
    const links = linksFor(of);
    expect(links.length).toBeGreaterThan(15);
    for (const to of new Set(links))
      expect(GUIDE.includes(to) || DECLARED.includes(`"${to}"`), to).toBe(true);
  }
});

describe("the reader's role", () => {
  it("a member is linked only to pages that open for a member", () => {
    const open = [...menuFor(MEMBER).map(({ to }) => to), "/apps/new", "/settings/account"];
    const closed = linksFor(MEMBER).filter(
      (to) => !open.includes(to) && !GUIDE.includes(to) && !to.startsWith("/connections/"),
    );
    expect(closed).toEqual([]);
    // The name of the page is still said.
    expect(words("troubleshooting", MEMBER)).toContain("Kondisi server");
    expect(words("sharing", MEMBER)).toContain("pengelola");
  });

  it("a manager is linked to the pages about the server", () => {
    const pages = ["/server", "/settings/users", "/settings/access", "/settings/version"];
    for (const of of [ALONE, MANAGER]) expect(linksFor(of)).toEqual(expect.arrayContaining(pages));
  });

  it("the page about spaces is linked only when there is one", () => {
    expect(linksFor(MANAGER)).toContain("/spaces");
    expect(linksFor(ALONE)).not.toContain("/spaces");
    // Where sharing starts.
    expect(linksFor(ALONE)).toContain("/spaces/share");
  });
});

describe("sharing the server", () => {
  it("covers starting, members, quotas, leaving, and the limits of trust", () => {
    const text = words("sharing", MANAGER);
    for (const part of [
      "Pakai server ini bersama",
      "Tambah anggota",
      "Batasi RAM dan disk",
      "Bekukan",
      "Hapus ruang",
      "Batas kepercayaan",
    ])
      expect(text, part).toContain(part);
    // Quotas are a choice, and nothing hides what root can do.
    expect(text).toMatch(/tanpa batas/i);
    expect(text).toMatch(/pengelola .*secara teknis dapat membuka semua/i);
    const trust = text.slice(text.indexOf("Batas kepercayaan"));
    for (const secret of ["GitHub", "Cloudflare", "penyimpanan", "Telegram", "Discord"])
      expect(trust, secret).toContain(secret);
  });

  it("no topic says that every user has the same power without saying when", () => {
    expect(words("access", MEMBER)).not.toMatch(/setiap pengguna memiliki kuasa yang sama/i);
  });
});
