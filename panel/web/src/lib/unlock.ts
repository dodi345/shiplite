// Aplikasi yang Variabel dan Perintahnya sedang terbuka di sesi ini. Hanya catatan untuk tampilan: server tetap
// memeriksa setiap permintaan (423 = terkunci).

const OPEN_MS = 10 * 60_000;

const timers = new Map<string, ReturnType<typeof setTimeout>>();
const listeners = new Set<() => void>();
/** Bertambah setiap sesi berakhir. */
let session = 0;
const changed = () => {
  for (const listener of listeners) listener();
};

export const isOpen = (app: string): boolean => timers.has(app);

export function opened(app: string): void {
  clearTimeout(timers.get(app));
  timers.set(
    app,
    setTimeout(() => locked(app), OPEN_MS),
  );
  changed();
}

/** Panggil sebelum mengirim kode, lalu panggil hasilnya setelah diterima; diabaikan jika sesinya sudah berakhir. */
export function opening(app: string): () => void {
  const mine = session;
  return () => {
    if (mine === session) opened(app);
  };
}

export function locked(app: string): void {
  clearTimeout(timers.get(app));
  if (timers.delete(app)) changed();
}

/** Sesi berakhir: semua aplikasi terkunci. */
export function clear(): void {
  for (const timer of timers.values()) clearTimeout(timer);
  timers.clear();
  session += 1;
  changed();
}

export function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}
