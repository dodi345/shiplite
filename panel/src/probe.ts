import { readFileSync } from "node:fs";
import https from "node:https";
import tls from "node:tls";

// Pemeriksaan dari dalam server: health check app node (langsung ke port), situs lewat Caddy
// (127.0.0.1:443 dengan SNI domain), sertifikat HTTPS, dan pemakaian CPU dari /proc/stat.

export type HealthResult = { status: number; ms: number };
export type CertResult = { validTo: number | null; issuer: string | null; error: string | null };
export type CpuTimes = { idle: number; total: number };

/** Health check app node di 127.0.0.1:<port>. status 0 = tidak menjawab. */
export async function checkHealth(port: number, path: string, timeoutMs = 3_000) {
  const started = Date.now();
  try {
    const res = await fetch(`http://127.0.0.1:${port}${path}`, {
      signal: AbortSignal.timeout(timeoutMs),
      redirect: "manual",
    });
    await res.body?.cancel();
    return { status: res.status, ms: Date.now() - started };
  } catch {
    return { status: 0, ms: Date.now() - started };
  }
}

/** GET https://<domain><path> lewat Caddy di server ini (bukan lewat Cloudflare). */
export function probeSite(
  domain: string,
  path: string,
  { port = 443, timeoutMs = 5_000 } = {},
): Promise<HealthResult> {
  const started = Date.now();
  return new Promise((resolve) => {
    let settled = false;
    const finish = (status: number) => {
      if (settled) return;
      settled = true;
      resolve({ status, ms: Date.now() - started });
    };
    const req = https.request(
      {
        host: "127.0.0.1",
        port,
        servername: domain,
        path,
        method: "GET",
        headers: { host: domain, "user-agent": "server-panel-monitor" },
        timeout: timeoutMs,
        agent: false,
      },
      (res) => {
        finish(res.statusCode ?? 0);
        res.destroy();
      },
    );
    req.on("timeout", () => req.destroy());
    req.on("error", () => finish(0));
    req.end();
  });
}

/** Sertifikat yang disajikan Caddy untuk domain ini (diverifikasi seperti browser). */
export function checkCert(
  domain: string,
  { port = 443, timeoutMs = 5_000 } = {},
): Promise<CertResult> {
  return new Promise((resolve) => {
    let settled = false;
    const finish = (result: CertResult) => {
      if (settled) return;
      settled = true;
      socket.destroy();
      resolve(result);
    };
    const socket = tls.connect({ host: "127.0.0.1", port, servername: domain, timeout: timeoutMs });
    socket.once("secureConnect", () => {
      const cert = socket.getPeerCertificate();
      const validTo = cert?.valid_to ? Date.parse(cert.valid_to) : Number.NaN;
      const rawIssuer = cert?.issuer ? (cert.issuer.O ?? cert.issuer.CN ?? null) : null;
      const issuer = Array.isArray(rawIssuer) ? (rawIssuer[0] ?? null) : rawIssuer;
      finish(
        Number.isNaN(validTo)
          ? { validTo: null, issuer, error: "masa berlaku tidak terbaca" }
          : { validTo, issuer, error: null },
      );
    });
    socket.once("timeout", () =>
      finish({ validTo: null, issuer: null, error: "waktu tunggu habis" }),
    );
    socket.once("error", (error: NodeJS.ErrnoException) =>
      finish({ validTo: null, issuer: null, error: error.code ?? error.message }),
    );
  });
}

/** Baris "cpu" pertama /proc/stat → waktu idle (idle + iowait) dan total (jiffies). */
export function parseProcStat(text: string): CpuTimes | null {
  const line = text.split("\n").find((l) => l.startsWith("cpu "));
  if (!line) return null;
  const values = line.trim().split(/\s+/).slice(1, 9).map(Number);
  if (values.length < 4 || values.some((v) => !Number.isFinite(v))) return null;
  const idle = (values[3] ?? 0) + (values[4] ?? 0);
  return { idle, total: values.reduce((a, b) => a + b, 0) };
}

/** Pemakaian CPU 0..1 di antara dua bacaan; null kalau tidak bisa dihitung. */
export function cpuUsage(previous: CpuTimes | null, current: CpuTimes | null): number | null {
  if (!previous || !current) return null;
  const total = current.total - previous.total;
  const idle = current.idle - previous.idle;
  if (total <= 0 || idle < 0) return null;
  return Math.min(1, Math.max(0, 1 - idle / total));
}

export function readCpuTimes(): CpuTimes | null {
  try {
    return parseProcStat(readFileSync("/proc/stat", "utf8"));
  } catch {
    return null;
  }
}
