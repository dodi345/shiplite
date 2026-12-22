import { readFileSync } from "node:fs";
import { runInNewContext } from "node:vm";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  applyTheme,
  chooseTheme,
  readTheme,
  THEME_KEY,
  type ThemeChoice,
} from "../../web/src/lib/theme-choice";

/** Skrip kecil yang memasang tema sebelum gambar pertama. */
const firstPaint = readFileSync(new URL("../../web/public/theme.js", import.meta.url), "utf8");

let saved: Map<string, string>;
let dataset: Record<string, string>;

const blocked = () => {
  throw new Error("penyimpanan diblokir");
};
const storage = () => ({
  getItem: (key: string) => saved.get(key) ?? null,
  setItem: (key: string, value: string) => void saved.set(key, value),
  removeItem: (key: string) => void saved.delete(key),
});

beforeEach(() => {
  saved = new Map();
  dataset = {};
  vi.stubGlobal("localStorage", storage());
  vi.stubGlobal("document", { documentElement: { dataset } });
});
afterEach(() => {
  chooseTheme("system");
  vi.unstubAllGlobals();
});

describe("pilihan tema", () => {
  it("tersimpan di peramban dan langsung dipasang", () => {
    chooseTheme("dark");
    expect(saved.get(THEME_KEY)).toBe("dark");
    expect(readTheme()).toBe("dark");
    expect(dataset.theme).toBe("dark");
  });

  it("Ikuti sistem menghapus kunci dan melepas tema dari halaman", () => {
    chooseTheme("light");
    chooseTheme("system");
    expect(saved.has(THEME_KEY)).toBe(false);
    expect(readTheme()).toBe("system");
    expect("theme" in dataset).toBe(false);
  });

  it("tanpa nilai atau nilai asing = system", () => {
    expect(readTheme()).toBe("system");
    saved.set(THEME_KEY, "ungu");
    expect(readTheme()).toBe("system");
    applyTheme(readTheme());
    expect("theme" in dataset).toBe(false);
  });

  it("penyimpanan diblokir: tidak melempar, pilihan berlaku sampai halaman ditutup", () => {
    vi.stubGlobal("localStorage", { getItem: blocked, setItem: blocked, removeItem: blocked });
    expect(readTheme()).toBe("system");
    chooseTheme("dark");
    expect(readTheme()).toBe("dark");
    expect(dataset.theme).toBe("dark");
    chooseTheme("system");
    expect(readTheme()).toBe("system");
  });
});

describe("theme.js (sebelum gambar pertama)", () => {
  const run = (localStorage: unknown) => {
    const page = { documentElement: { dataset: {} as Record<string, string> } };
    runInNewContext(firstPaint, { localStorage, document: page });
    return page.documentElement.dataset.theme;
  };

  it("membaca kunci dan nilai yang sama dengan theme-choice", () => {
    for (const choice of ["light", "dark"] satisfies ThemeChoice[]) {
      saved.set(THEME_KEY, choice);
      expect(run(storage())).toBe(choice);
    }
  });

  it("tanpa nilai, nilai asing, atau penyimpanan diblokir: mengikuti sistem tanpa melempar", () => {
    expect(run(storage())).toBeUndefined();
    saved.set(THEME_KEY, "ungu");
    expect(run(storage())).toBeUndefined();
    expect(run({ getItem: blocked })).toBeUndefined();
  });
});
