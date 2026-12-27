import { useCallback, useState } from "react";
import { useNavigate } from "react-router";
import {
  ApiError,
  type AppInfo,
  errorText,
  getApp,
  getGithub,
  getNotifications,
  type ReleaseRef,
  removeApp,
  restartApp,
  rollbackApp,
} from "../../api";
import { githubReady } from "../../lib/github-problem";
import { addressOf, sharingWith } from "../../lib/repo-apps";
import { waitForPanel } from "../../lib/restart";
import { joinWords } from "../../lib/runtime-rules";
import { useOverview } from "../../overview";
import { type ToastInput, useToast } from "../../toast";
import { Field } from "../../ui/controls";
import { unlessClosed, useConfirm } from "../../ui/dialog";
import { FieldProblem, FormDialog } from "../../ui/form-dialog";
import { useJob } from "../../ui/jobs";
import { keptDatabases, useDatabasesOf } from "../databases/AppDatabases";
import { dropDraft, sameOwner } from "../new-app/draft";
import { followPanelRollback } from "./panel-rollback";
import { useLive } from "./use-live";

/** Versi untuk dibaca: judul commit, atau kode versinya jika judulnya tidak ada. */
export const versionTitle = (ref: Pick<ReleaseRef, "sha" | "title">) =>
  ref.title || `Versi ${ref.sha.slice(0, 7)}`;

export const siteUrl = (app: AppInfo): string | null =>
  app.current && app.domains[0] ? `https://${addressOf(app)}` : null;

/** Aksi yang mematikan panel: koneksi yang putus berarti panel sedang berhenti. Penolakan dari panel tetap dilempar. */
async function stoppingPanel(action: () => Promise<unknown>): Promise<void> {
  try {
    await action();
  } catch (error) {
    if (!(error instanceof ApiError && error.dropped)) throw error;
  }
}

async function restartPanel(): Promise<ToastInput> {
  const { startedAt } = await getNotifications();
  await stoppingPanel(() => restartApp("panel"));
  return (await waitForPanel(startedAt)) === "restarted"
    ? { tone: "ok", title: "panel telah dimulai ulang dan berjalan normal" }
    : {
        tone: "warn",
        title: "Panel belum menjawab setelah 90 detik",
        description: "Tunggu sebentar, lalu muat ulang halaman ini.",
      };
}

async function rollbackPanel(to: ReleaseRef): Promise<ToastInput> {
  const code = to.sha.slice(0, 7);
  const { startedAt } = await getNotifications();
  await stoppingPanel(() => rollbackApp("panel", "panel"));
  const result = await followPanelRollback({
    to: to.release,
    startedAt,
    read: async (signal) => {
      const [app, notifications] = await Promise.all([
        getApp("panel", signal),
        // Versi panel yang lebih lama belum memiliki alamat ini; versinya tetap terbaca.
        getNotifications(signal).catch(() => null),
      ]);
      return {
        release: app.current?.release ?? null,
        startedAt: notifications?.startedAt ?? null,
      };
    },
  });
  if (result === "done")
    return {
      tone: "ok",
      title: `panel telah dikembalikan ke ${code}`,
      description: "Muat ulang halaman ini untuk memakai versi tersebut.",
    };
  if (result === "reverted")
    return {
      tone: "bad",
      title: `panel gagal dikembalikan ke ${code}`,
      description: "Versi itu tidak berjalan normal, jadi panel kembali memakai versi semula.",
    };
  return {
    tone: "warn",
    title: `Belum dapat dipastikan apakah panel sudah dikembalikan ke ${code}`,
    description: "Muat ulang halaman ini, lalu periksa versinya di tab Deployment.",
  };
}

type Words = { loading: string; note?: string; failure: string; unknown: string };

/**
 * Mulai ulang dan kembali ke versi sebelumnya, dengan konfirmasi. Dialognya langsung ditutup; kemajuan dan hasilnya
 * tampil sebagai notifikasi, juga setelah pindah halaman. `busy` = nama aplikasi yang sedang diubah.
 */
export function useAppActions(onChanged?: () => void) {
  const [busy, setBusy] = useState<ReadonlySet<string>>(new Set());
  const toast = useToast();
  const confirm = useConfirm();
  const { reload } = useOverview();
  const refresh = () => {
    reload();
    onChanged?.();
  };

  const run = async (name: string, words: Words, action: () => Promise<ToastInput>) => {
    setBusy((old) => new Set(old).add(name));
    const id = toast.show({
      tone: "loading",
      title: words.loading,
      description: words.note,
    });
    try {
      toast.update(id, await action());
    } catch (error) {
      // Permintaannya mungkin sudah diterima server. Untuk panel sendiri, yang putus di sini belum mengirim apa pun.
      const unknown = name !== "panel" && error instanceof ApiError && error.dropped;
      toast.update(
        id,
        unknown
          ? {
              tone: "warn",
              title: words.unknown,
              description: "Koneksi ke panel terputus. Periksa keadaannya di halaman ini.",
            }
          : { tone: "bad", title: words.failure, description: errorText(error) },
      );
    }
    setBusy((old) => new Set([...old].filter((other) => other !== name)));
    refresh();
  };

  const restart = (name: string) =>
    confirm({
      title: `Mulai ulang ${name}?`,
      text:
        name === "panel"
          ? "Panel tidak dapat dibuka selama beberapa detik. Aplikasi lain tetap berjalan."
          : "Aplikasi dihentikan selama beberapa detik, lalu diperiksa hingga berjalan normal.",
      action: "Mulai ulang",
      run: async () => {
        void run(
          name,
          {
            loading: `Memulai ulang ${name}…`,
            failure: `${name} gagal dimulai ulang`,
            unknown: `Belum diketahui apakah ${name} sudah dimulai ulang`,
          },
          async () => {
            if (name === "panel") return restartPanel();
            await restartApp(name);
            return { tone: "ok", title: `${name} telah dimulai ulang dan berjalan normal` };
          },
        );
      },
    });

  const rollback = ({ name, current, previous }: AppInfo) => {
    if (!previous) return;
    const to = previous.sha.slice(0, 7);
    const now = current ? `${name} saat ini menggunakan ${current.sha.slice(0, 7)}. ` : "";
    confirm({
      title: `Kembalikan ke ${to}?`,
      text: `${now}Data dan variabel tidak berubah.${
        name === "panel" ? " Panel tidak dapat dibuka selama beberapa saat." : ""
      }`,
      action: "Kembalikan versi sebelumnya",
      typeName: name,
      run: async ({ signal }) => {
        // Server selalu memakai versi sebelumnya yang terbaru; deployment lain mungkin baru saja selesai.
        const latest = await unlessClosed(signal, getApp(name));
        if (
          latest.previous?.release !== previous.release ||
          latest.current?.release !== current?.release
        ) {
          refresh();
          throw new Error(
            `Versi ${name} berubah sejak halaman ini dimuat, jadi belum ada yang dikembalikan. Tutup dialog ini, lalu periksa versinya.`,
          );
        }
        void run(
          name,
          {
            loading: `Mengembalikan ${name} ke ${to}…`,
            note: name === "panel" ? "Proses ini dapat memerlukan beberapa menit." : undefined,
            failure: `${name} gagal dikembalikan`,
            unknown: `Belum diketahui apakah ${name} sudah dikembalikan ke ${to}`,
          },
          async () => {
            if (name === "panel") return rollbackPanel(previous);
            await rollbackApp(name, name);
            return { tone: "ok", title: `${name} telah dikembalikan ke ${to}` };
          },
        );
      },
    });
  };
  return { restart, rollback, busy };
}

/** Whether the server can change the secrets of this app at GitHub; null = no repository, or not known right now. */
export function useGithubFor({ repo }: Pick<AppInfo, "repo">): boolean | null {
  const bound = repo != null;
  const { data } = useLive(
    useCallback(() => (bound ? getGithub() : Promise.resolve(null)), [bound]),
    null,
  );
  return githubReady(data);
}

/** Dialog Hapus aplikasi; penghapusannya berjalan sebagai proses di server. */
/** What happens to the addresses that this app shares with others. */
export function sharedAfterRemoval(app: AppInfo, apps: AppInfo[]): string {
  const others = app.current ? sharingWith(app, apps) : [];
  if (others.length === 0) return "";
  const names = joinWords(others.map(({ name }) => name));
  if (!app.paths?.length)
    return ` ${names} tetap menjawab bagiannya di domain yang sama, dan alamat lainnya menampilkan 404.`;
  const main = others.find(({ paths }) => !paths?.length);
  const own = joinWords(app.paths.map((path) => `${app.domains[0]}${path}`));
  return main
    ? ` Setelah itu ${own} dijawab oleh ${main.name}.`
    : ` Setelah itu ${own} menampilkan 404.`;
}

export function RemoveAppDialog({ app, onClose }: { app: AppInfo; onClose: () => void }) {
  const { name } = app;
  const [typed, setTyped] = useState("");
  const [purge, setPurge] = useState(false);
  const [removeSecrets, setRemoveSecrets] = useState(true);
  const repo = app.repo ?? null;
  const { begin } = useJob();
  const navigate = useNavigate();
  const connected = useGithubFor(app);
  const databases = useDatabasesOf(name);
  const { data: overview } = useOverview();
  const choices = [
    {
      value: false,
      title: "Simpan data dan variabel",
      text: "Tetap ada di server, dan dipakai lagi jika Anda menambahkan aplikasi dengan nama yang sama.",
    },
    {
      value: true,
      title: "Hapus juga data dan variabel",
      text: app.backup?.lastSuccessAt
        ? "Tindakan ini tidak dapat dibatalkan, kecuali melalui cadangan."
        : "Tindakan ini tidak dapat dibatalkan. Aplikasi ini belum memiliki cadangan.",
    },
  ];

  return (
    <FormDialog
      title={`Hapus ${name}?`}
      text={`${
        app.current
          ? "Aplikasi dihentikan, domainnya dilepas, dan kunci deployment dicabut."
          : "Aplikasi dihapus dari daftar dan kunci deployment dicabut."
      } Cadangan yang sudah tersimpan tidak ikut dihapus.${sharedAfterRemoval(app, overview?.apps ?? [])}${keptDatabases(databases.data, databases.error !== null)}`}
      action={purge ? "Hapus aplikasi dan data" : "Hapus aplikasi"}
      danger
      code
      check={() => {
        if (typed.trim() !== name)
          throw new FieldProblem("confirm", `Teks harus sama persis: ${name}`);
      }}
      run={async ({ code }) => {
        const mine = sameOwner();
        await begin(
          removeApp(name, {
            confirm: name,
            purge,
            removeSecrets: repo !== null && connected !== false && removeSecrets,
            code,
          }),
          (job) => {
            if (job.status === "ok") mine(() => dropDraft(name));
            // Halaman aplikasi yang sudah tidak ada tidak berguna; halaman lain dibiarkan.
            const here = window.location.pathname.split("/");
            if (job.status === "ok" && here[1] === "apps" && here[2] === name) navigate("/");
          },
        );
      }}
      onClose={onClose}
    >
      {(field) => (
        <>
          <fieldset className="app-choice">
            <legend className="sr-only">Data aplikasi</legend>
            {choices.map(({ value, title, text }) => (
              <label key={title} className="c">
                <input
                  type="radio"
                  name="purge"
                  checked={purge === value}
                  onChange={() => setPurge(value)}
                />
                <span>
                  {title}
                  <small>{text}</small>
                </span>
              </label>
            ))}
          </fieldset>
          {repo && (
            <label className="c app-secrets">
              <input
                type="checkbox"
                checked={connected !== false && removeSecrets}
                disabled={connected === false}
                onChange={(event) => setRemoveSecrets(event.target.checked)}
              />
              <span>
                Hapus juga secret deployment di {repo.fullName}
                <small>
                  {connected === false
                    ? "GitHub sedang tidak terhubung, jadi secret tidak dapat dihapus dari sini. Hapus sendiri di GitHub: Settings › Secrets and variables › Actions."
                    : "Kode dan berkas di repositori tidak diubah."}
                </small>
              </span>
            </label>
          )}
          <Field
            label={
              <span>
                Ketik <strong>{name}</strong> untuk melanjutkan
              </span>
            }
          >
            <input
              value={typed}
              onChange={(event) => setTyped(event.target.value)}
              autoComplete="off"
              autoCapitalize="none"
              spellCheck={false}
              {...field("confirm")}
            />
          </Field>
        </>
      )}
    </FormDialog>
  );
}
