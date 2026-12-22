// Apakah ada dialog yang terbuka. Notifikasi menunggu sampai dialog ditutup: di belakang dialog ia tidak terlihat, tidak
// dapat diklik, dan tidak dibacakan pembaca layar.

let open = false;
const listeners = new Set<() => void>();

export const isDialogOpen = (): boolean => open;

export function setDialogOpen(value: boolean): void {
  if (open === value) return;
  open = value;
  for (const listener of listeners) listener();
}

export function subscribeDialog(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}
