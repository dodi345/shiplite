// Alamat quick tunnel cloudflared, dibaca dari server metrics-nya. Aturan bacanya sama dengan
// engine/lib/tunnel.js (panel tidak bisa mengimpor kode engine).

const HOST_RE = /^[a-z0-9-]+\.trycloudflare\.com$/;
const TIMEOUT_MS = 2000;
const REFRESH_MS = 2000;
// Jawaban `/quicktunnel` hanya puluhan byte; body yang lebih panjang tidak dibaca.
const MAX_BODY = 4096;

/** ready: tunnel tersambung ke Cloudflare. Host bisa ada walau tunnel sedang putus. */
export type TunnelStatus = { host: string | null; ready: boolean };
export type TunnelReader = {
  /** Selalu membaca ulang; tidak pernah melempar. Host hasilnya disimpan untuk `cached`. */
  read(): Promise<TunnelStatus>;
  /**
   * Host tunnel saat ini menurut cloudflared. `requestHost` (Host kiriman, tidak dipercaya) hanya menentukan
   * perlu tidaknya membaca ulang, maksimal sekali per 2 detik.
   */
  hostFor(requestHost: string | undefined): Promise<string | null>;
  /** Host dari pembacaan terakhir; null = belum dibaca atau pembacaan terakhir gagal. */
  cached(): string | null;
};

/** Body sebagai teks; lebih dari MAX_BODY byte = error (sisanya tidak dibaca). */
async function limitedText(res: Response): Promise<string> {
  const chunks: Uint8Array[] = [];
  let size = 0;
  for await (const chunk of res.body ?? []) {
    size += chunk.length;
    if (size > MAX_BODY) throw new Error("jawaban metrics terlalu panjang");
    chunks.push(chunk);
  }
  return Buffer.concat(chunks).toString("utf8");
}

export function createTunnelReader(deps: {
  metricsUrl: () => string;
  fetch: typeof fetch;
  now: () => number;
}): TunnelReader {
  let host: string | null = null;
  let refreshedAt = Number.NEGATIVE_INFINITY;
  let refreshing: Promise<unknown> | null = null;
  // Nomor urut mulai membaca: pembacaan lama yang selesai belakangan tidak menimpa hasil yang lebih baru.
  let started = 0;
  let stored = 0;

  const fetchStatus = async (): Promise<TunnelStatus> => {
    try {
      const base = deps.metricsUrl();
      // Redirect ditolak: panel hanya boleh membaca server metrics itu sendiri.
      const init: RequestInit = { signal: AbortSignal.timeout(TIMEOUT_MS), redirect: "error" };
      const [ready, quick] = await Promise.all([
        deps.fetch(`${base}/ready`, init),
        deps.fetch(`${base}/quicktunnel`, init),
      ]);
      await ready.body?.cancel();
      // `/quicktunnel` tetap menjawab hostname walau tunnel putus; yang menentukan hidup adalah `/ready`.
      const { hostname } = JSON.parse(await limitedText(quick)) as { hostname?: unknown };
      if (typeof hostname !== "string" || !HOST_RE.test(hostname))
        return { host: null, ready: false };
      return { host: hostname, ready: ready.status === 200 };
    } catch {
      return { host: null, ready: false };
    }
  };

  const read = async () => {
    started += 1;
    const order = started;
    const status = await fetchStatus();
    if (order > stored) {
      stored = order;
      host = status.host;
    }
    return status;
  };

  return {
    read,
    async hostFor(requestHost) {
      if (host !== null && requestHost === host) return host;
      if (refreshing === null && deps.now() - refreshedAt >= REFRESH_MS) {
        refreshedAt = deps.now();
        refreshing = read().finally(() => {
          refreshing = null;
        });
      }
      await refreshing;
      return host;
    },
    cached: () => host,
  };
}
