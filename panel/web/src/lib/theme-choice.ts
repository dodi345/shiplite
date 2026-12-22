// Pilihan tema, disimpan di peramban ini saja. Tidak ada nilai = ikuti sistem.
// web/public/theme.js membaca kunci yang sama sebelum gambar pertama.

export type ThemeChoice = "light" | "dark" | "system";
export const THEME_KEY = "panel-theme";

/** Pilihan yang tidak dapat disimpan (penyimpanan diblokir); berlaku sampai halaman ditutup. */
let unsaved: ThemeChoice | null = null;
const listeners = new Set<() => void>();

export function readTheme(): ThemeChoice {
  if (unsaved !== null) return unsaved;
  try {
    const value = localStorage.getItem(THEME_KEY);
    return value === "light" || value === "dark" ? value : "system";
  } catch {
    return "system";
  }
}

export function applyTheme(choice: ThemeChoice): void {
  const { dataset } = document.documentElement;
  if (choice === "system") delete dataset.theme;
  else dataset.theme = choice;
}

export function chooseTheme(choice: ThemeChoice): void {
  try {
    if (choice === "system") localStorage.removeItem(THEME_KEY);
    else localStorage.setItem(THEME_KEY, choice);
    unsaved = null;
  } catch {
    unsaved = choice;
  }
  applyTheme(choice);
  for (const listener of listeners) listener();
}

export function subscribeTheme(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}
