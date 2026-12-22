// @ts-check
// Satu permintaan lewat stdin/stdout: satu baris JSON masuk, satu baris JSON keluar, lalu proses selesai
// (dipakai bin/shiplite-agent; systemd memberikan koneksi socket sebagai stdin dan stdout).

const REQUEST_TIMEOUT_MS = 10_000;

/**
 * @param {{ maxBytes: number, handle: (request: unknown) => Promise<unknown> }} opts
 */
export function serveRequest({ maxBytes, handle }) {
  const { stdin, stdout } = process;
  // Pemanggil bisa mati sebelum dijawab: perubahan env panel me-restart panel, yang sedang menunggu jawabannya. Koneksi
  // yang putus tidak boleh menghentikan proses ini di tengah health check, sebelum env lama sempat dikembalikan.
  stdin.on("error", () => {});
  stdout.on("error", () => {});

  /** @param {unknown} response */
  const reply = (response) => {
    stdout.write(`${JSON.stringify(response)}\n`, () => process.exit(0));
  };

  let buffer = "";
  const timer = setTimeout(() => {
    stdin.pause();
    reply({ ok: false, error: "permintaan tidak lengkap" });
  }, REQUEST_TIMEOUT_MS);
  stdin.setEncoding("utf8");
  stdin.on("data", async (chunk) => {
    buffer += chunk;
    const tooBig = buffer.length > maxBytes;
    const newline = buffer.indexOf("\n");
    if (!tooBig && newline === -1) return;
    clearTimeout(timer);
    stdin.pause();
    stdin.removeAllListeners("data");
    if (tooBig) {
      reply({ ok: false, error: "permintaan terlalu besar" });
      return;
    }
    let request;
    try {
      request = JSON.parse(buffer.slice(0, newline));
    } catch {
      reply({ ok: false, error: "bukan JSON valid" });
      return;
    }
    reply(await handle(request));
  });
}
