import type { Deployment } from "../../api";
import { type AppForm, defaultsFor } from "../../lib/manifest";

// Aplikasi yang sudah terdaftar tetapi belum pernah di-deploy: server belum menyimpan deploy.json-nya, jadi isiannya
// diingat di peramban ini supaya penyiapannya dapat dilanjutkan. Kunci dan nilai variabel tidak pernah ada di sini.

/** Langkah yang memiliki alamat sendiri: 1 = informasi, 2 = GitHub, 3 = variabel dan deployment. */
export type Step = 1 | 2 | 3;
/** Tanpa `step`: halamannya memilih langkah dari keadaan aplikasi. */
export const setupPath = (app: string, step?: Step) =>
  `/apps/new?app=${app}${step === undefined ? "" : `&step=${step}`}`;

export type Draft = {
  form: AppForm | null;
  step: 2 | 3;
  /** Port yang dipesan saat mendaftar; null = tidak ada, atau tidak diketahui di peramban ini. */
  reserved: number | null;
  /** Baru didaftarkan dan riwayatnya belum pernah dilihat. */
  fresh: boolean;
  /** Waktu deployment terakhir dari sebelum aplikasi didaftarkan (dihapus tanpa datanya, lalu dibuat lagi). */
  before: string | null;
};

const keyOf = (app: string) => `panel-new-app:${app}`;

/** Isian yang utuh untuk aplikasi ini, atau null. Isinya dapat berasal dari versi panel lain. */
function formOf(value: unknown, app: string): AppForm | null {
  if (typeof value !== "object" || value === null) return null;
  const form = value as AppForm;
  if (form.name !== app || !["node", "python", "php", "binary", "static"].includes(form.type))
    return null;
  const texts = (list: unknown) => Array.isArray(list) && list.every((v) => typeof v === "string");
  const sound = Object.entries({ ...defaultsFor(form.type), domain: "" }).every(([key, usual]) => {
    const mine = form[key as keyof AppForm];
    if (key === "port") return mine === null || Number.isInteger(mine);
    return Array.isArray(usual) ? texts(mine) : typeof mine === typeof usual;
  });
  return sound ? form : null;
}

export function readDraft(app: string): Draft | null {
  try {
    const saved = JSON.parse(localStorage.getItem(keyOf(app)) ?? "null");
    return (
      saved && {
        form: formOf(saved.form, app),
        step: saved.step === 3 ? 3 : 2,
        reserved: Number.isInteger(saved.reserved) ? saved.reserved : null,
        fresh: saved.fresh === true,
        before: typeof saved.before === "string" ? saved.before : null,
      }
    );
  } catch {
    return null;
  }
}

function write(app: string, draft: Draft): void {
  try {
    localStorage.setItem(keyOf(app), JSON.stringify(draft));
  } catch {
    // Penyimpanan diblokir: penyiapan tetap dapat diselesaikan selama halaman ini terbuka.
  }
}

export function dropDraft(app: string): void {
  try {
    localStorage.removeItem(keyOf(app));
  } catch {
    // Tidak ada yang tersimpan.
  }
}

/**
 * Sebelum pendaftaran dikirim: jika jawabannya hilang, isiannya tetap ada. Hasilnya mengembalikan yang tersimpan
 * sebelumnya, untuk pendaftaran yang ditolak.
 */
export function startDraft(form: AppForm): () => void {
  const old = readDraft(form.name);
  write(form.name, { form, step: 2, reserved: form.port, fresh: true, before: null });
  return () => (old ? write(form.name, old) : dropDraft(form.name));
}

const EMPTY: Draft = { form: null, step: 2, reserved: null, fresh: false, before: null };
const update = (app: string, change: Partial<Draft>) =>
  write(app, { ...(readDraft(app) ?? EMPTY), ...change });

/** Isian yang diubah setelah aplikasi terdaftar. */
export const saveForm = (form: AppForm) => update(form.name, { form, step: 2 });
export const saveStep = (app: string, step: 2 | 3) => update(app, { step });

/** Dipanggil dengan keadaan pertama setelah mendaftar: deployment yang sudah ada saat itu berasal dari sebelumnya. */
export function setBaseline(app: string, lastDeploy: Deployment | null): void {
  if (readDraft(app)?.fresh) update(app, { fresh: false, before: lastDeploy?.at ?? null });
}

/**
 * Deployment gagal milik penyiapan ini, untuk aplikasi yang belum memiliki versi berjalan. Riwayat tetap ada saat
 * aplikasi dihapus tanpa datanya, dan engine tidak mengirim waktu pendaftaran: di peramban lain, kegagalan lama
 * tidak dapat dibedakan.
 */
export function recentFailure(
  draft: Draft | null,
  lastDeploy: Deployment | null,
): Deployment | null {
  // Yang berhasil selalu memiliki versi berjalan; tanpa itu, hasilnya dari sebelum aplikasi dihapus.
  if (lastDeploy?.result !== "failed" || draft?.fresh || lastDeploy.at === draft?.before)
    return null;
  return lastDeploy;
}

/** Langkah yang dibuka oleh "Lanjutkan penyiapan". Ada deployment yang masuk = GitHub sudah terhubung. */
export const resumeStep = (draft: Draft | null, lastDeploy: Deployment | null): 2 | 3 =>
  recentFailure(draft, lastDeploy) !== null ? 3 : (draft?.step ?? 2);
