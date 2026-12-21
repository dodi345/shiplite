// Tema: ikut sistem, kecuali pengguna memilih terang/gelap (disimpan di browser ini saja).

export type Theme = "light" | "dark";
const KEY = "panel-theme";

function stored(): Theme | null {
  try {
    const value = localStorage.getItem(KEY);
    return value === "light" || value === "dark" ? value : null;
  } catch {
    return null;
  }
}

export function effectiveTheme(): Theme {
  return (
    stored() ?? (window.matchMedia?.("(prefers-color-scheme: dark)").matches ? "dark" : "light")
  );
}

export function applyStoredTheme(): void {
  const theme = stored();
  if (theme) document.documentElement.dataset.theme = theme;
}

export function setTheme(theme: Theme): void {
  document.documentElement.dataset.theme = theme;
  try {
    localStorage.setItem(KEY, theme);
  } catch {
    // Penyimpanan diblokir: tema tetap berlaku sampai halaman ditutup.
  }
}
