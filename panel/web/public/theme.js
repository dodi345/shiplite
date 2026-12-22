// Memasang tema pilihan pengguna sebelum gambar pertama. Berkas terpisah karena CSP menolak skrip inline.
// Kunci dan nilainya sama dengan web/src/lib/theme-choice.ts.
try {
  const choice = localStorage.getItem("panel-theme");
  if (choice === "light" || choice === "dark") document.documentElement.dataset.theme = choice;
} catch {
  // Penyimpanan diblokir: ikuti sistem.
}
