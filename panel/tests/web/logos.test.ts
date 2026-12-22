import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { LangMark } from "../../web/src/ui/controls";
import {
  FRAMEWORK_LOGOS,
  type Framework,
  LANGUAGE_LOGOS,
  type Language,
  LOGOS,
} from "../../web/src/ui/logos";

// Literal lists until the engine (Task 3) sends the values.
const LANGUAGES: Language[] = ["node", "php", "python", "go", "rust", "bun", "static", "other"];
const FRAMEWORKS: Framework[] = [
  ...(["next", "astro", "nuxt", "svelte", "vite", "react", "vue", "express"] as const),
  ...(["fastify", "hono", "nestjs", "laravel", "django", "flask", "fastapi", "elysia"] as const),
];

type Props = Parameters<typeof LangMark>[0];
const mark = (props: Props) => renderToStaticMarkup(createElement(LangMark, props));

describe("LangMark", () => {
  it("type only: same as before", () => {
    for (const type of ["node", "python", "php", "binary", "static"] as const) {
      const { color, path } = LOGOS[type];
      expect(mark({ type })).toBe(
        `<span class="av" aria-hidden="true"><svg viewBox="0 0 24 24" fill="${color}" aria-hidden="true" focusable="false"><path d="${path}"></path></svg></span>`,
      );
      expect(mark({ type, language: null, framework: null })).toBe(mark({ type }));
    }
    expect(mark({ type: null })).toBe('<span class="av" aria-hidden="true">?</span>');
  });

  it("order: framework, then language, then type", () => {
    const next = mark({ type: "node", language: "node", framework: "next" });
    expect(next).not.toBe(mark({ type: "node" }));
    expect(mark({ type: null, framework: "next" })).toBe(next);
    expect(mark({ type: "binary", language: "rust" })).not.toBe(mark({ type: "binary" }));
    expect(mark({ type: "binary", language: "go" })).toBe(mark({ type: "binary" }));
  });

  it("every framework has a logo or falls back to its language", () => {
    for (const framework of FRAMEWORKS) {
      for (const language of LANGUAGES) {
        const got = mark({ type: "node", language, framework });
        expect(got).toContain("<path ");
        if (FRAMEWORK_LOGOS[framework] === undefined)
          expect(got).toBe(mark({ type: "node", language }));
      }
    }
  });

  it("logos whose brand rules do not allow it are left out", () => {
    for (const framework of ["react", "express", "laravel"] as const)
      expect(FRAMEWORK_LOGOS[framework]).toBeUndefined();
  });

  it("every language has a logo; 'other' is neutral", () => {
    for (const language of LANGUAGES) expect(LANGUAGE_LOGOS[language]).toBeDefined();
    const other = mark({ type: "binary", language: "other" });
    expect(other).toContain('fill="currentColor"');
    expect(other).not.toBe(mark({ type: "binary" }));
  });

  it("a value the panel does not know yet falls back to type", () => {
    const unknown = { type: "node", language: "zig", framework: "remix" } as unknown as Props;
    expect(mark(unknown)).toBe(mark({ type: "node" }));
  });

  it("black logos follow the text colour", () => {
    for (const framework of ["next", "astro", "django"] as const)
      expect(mark({ type: null, framework })).toContain('fill="currentColor"');
    expect(mark({ type: null, language: "rust" })).toContain('fill="currentColor"');
  });

  it("Astro is at least 24px, per its brand guide", () => {
    expect(mark({ type: null, framework: "astro", big: false })).toContain('class="min24"');
  });

  it("Bun uses the official logo in its original colours", () => {
    const bun = mark({ type: "binary", language: "bun" });
    expect(bun).toContain('viewBox="0 0 80 70"');
    expect(bun).toContain('fill="#fbf0df"');
  });
});
