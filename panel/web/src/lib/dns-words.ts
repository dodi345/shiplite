import type { JobView } from "../api";
import { sentence } from "../format";
import type { ToastInput } from "../toast";
import { jobResult } from "./job-result";
import { joinWords } from "./runtime-rules";

type Zones = { zones: unknown[]; outside: { domain: string }[] };

/**
 * Domain di luar zona token. Engine (ensureAppDns di engine/lib/dns.js) menolak deployment-nya, kecuali jika token
 * tidak melihat zona apa pun: itu dianggap masalah token, jadi hanya diperingatkan.
 */
export const outsideText = ({ zones }: Zones): string =>
  zones.length === 0
    ? "Token Cloudflare tidak dapat melihat zona apa pun, jadi DNS domain ini tidak diatur. Deployment tetap berjalan. Periksa izin Zone:Read dan zona yang termasuk dalam token, lalu ganti tokennya."
    : "Zonanya belum ada di akun Cloudflare atau belum termasuk dalam token, sehingga deployment berikutnya ditolak. Tambahkan domain ini ke Cloudflare, ganti nameserver-nya di penyedia domain Anda, lalu sertakan zonanya dalam token.";

/** Hasil Sinkronkan DNS yang terhalang domain di luar token; null = notifikasi biasa sudah cukup. */
export function syncResult(job: JobView, { zones, outside }: Zones): ToastInput | null {
  const result = jobResult(job);
  if (job.status !== "failed" || result.tone !== "warn" || outside.length === 0) return null;
  if (zones.length === 0)
    return {
      ...result,
      description:
        "Token Cloudflare tidak dapat melihat zona apa pun, jadi DNS tidak diatur. Deployment tetap berjalan. Periksa izin Zone:Read dan zona yang termasuk dalam token, lalu ganti tokennya.",
    };
  return {
    ...result,
    description: `${joinWords(outside.map(({ domain }) => domain))} belum dapat diatur karena zonanya tidak ada di akun Cloudflare atau tidak termasuk dalam token. Tambahkan zonanya dan perbarui token; jika tidak, deployment berikutnya ditolak. Baca log untuk memeriksa domain lainnya.`,
  };
}

/** Alasan konflik dari decideRecord (engine/lib/dns.js) menjadi penjelasan dan langkah berikutnya. */
export function conflictText(reason: string | null): string {
  const owner = /^dipakai app "(.+)"$/.exec(reason ?? "")?.[1];
  if (owner)
    return `Domain ini sudah digunakan oleh aplikasi ${owner}. Hapus domain ini dari salah satu deploy.json, lalu lakukan deployment.`;
  const types = /^sudah punya record (\S+) yang tidak dibuat platform$/.exec(reason ?? "")?.[1];
  if (types)
    return `Sudah ada catatan ${types.split("+").join(" dan ")} yang tidak dibuat oleh Shiplite. Hapus catatan tersebut di Cloudflare, lalu sinkronkan DNS.`;
  const text = sentence(reason);
  return text.charAt(0).toUpperCase() + text.slice(1);
}
