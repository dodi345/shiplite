// Menunggu panel yang memulai ulang dirinya sendiri. Selama itu koneksi putus, jadi kegagalan bukan kesalahan.

const EVERY_MS = 1_000;
const LIMIT_MS = 90_000;
/** Satu permintaan yang menggantung (proses lama sudah mati) tidak boleh menahan pemeriksaan berikutnya. */
const REQUEST_MS = 5_000;

/** Waktu mulai panel yang sekarang menjawab; null = belum menjawab. */
async function currentStart(): Promise<string | null> {
  const abort = new AbortController();
  const timer = setTimeout(() => abort.abort(), REQUEST_MS);
  try {
    // /api/health tidak menyebut startedAt; sesi tersimpan di database, jadi tetap berlaku setelah panel kembali.
    const res = await fetch("/api/notifications", { cache: "no-store", signal: abort.signal });
    if (!res.ok) return null;
    const { startedAt } = (await res.json()) as { startedAt?: unknown };
    return typeof startedAt === "string" ? startedAt : null;
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

/** `startedAt`: nilai dari GET /api/notifications sebelum panel dimulai ulang (atau dari jawaban 202-nya). */
export async function waitForPanel(startedAt: string): Promise<"restarted" | "timeout"> {
  const deadline = Date.now() + LIMIT_MS;
  while (Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, EVERY_MS));
    const now = await currentStart();
    if (now !== null && now !== startedAt) return "restarted";
  }
  return "timeout";
}
