import { readFileSync } from "node:fs";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { MemoryRouter } from "react-router";
import { expect, it, vi } from "vitest";
import { TOPICS } from "../../web/src/pages/guide/topics";

// Only the text and links matter here; the copy button needs a browser.
vi.mock("../../web/src/ui/copy", () => ({ CopyButton: () => null }));

const html = (id: string) =>
  renderToStaticMarkup(
    createElement(MemoryRouter, null, TOPICS.find((entry) => entry.id === id)?.body),
  );
/** Where the addresses of pages and tabs are declared. */
const DECLARED = ["main.tsx", "lib/connection-tabs.ts", "pages/Settings.tsx", "pages/Activity.tsx"]
  .map((file) => readFileSync(new URL(`../../web/src/${file}`, import.meta.url), "utf8"))
  .join("\n");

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
  const links = TOPICS.flatMap(({ id }) =>
    [...html(id).matchAll(/href="(\/[^"]*)"/g)].map(([, to]) => to as string),
  );
  expect(links.length).toBeGreaterThan(15);
  const topics = TOPICS.map(({ id }) => `/guide/${id}`);
  for (const to of new Set(links))
    expect(topics.includes(to) || DECLARED.includes(`"${to}"`), to).toBe(true);
});
