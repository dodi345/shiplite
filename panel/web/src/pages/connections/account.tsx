import { useState } from "react";
import { type AccountKind, disconnect, type LastTest, testConnection } from "../../api";
import { ActionProblem } from "../../lib/action-problem";
import { answerLost } from "../../lib/backup-outcome";
import { joinWords } from "../../lib/runtime-rules";
import { useToast, withToast } from "../../toast";
import { Notice } from "../../ui/controls";
import { useConfirm } from "../../ui/dialog";
import { Outside } from "./Guide";

// Test and disconnect for GitHub, Cloudflare and backup storage; shared by the list and their own pages.

export const ACCOUNT: Record<AccountKind, string> = {
  github: "GitHub",
  cloudflare: "Cloudflare DNS",
  storage: "Penyimpanan cadangan",
};

const CONSEQUENCE: Record<AccountKind, string> = {
  github:
    "Kunci GitHub App dihapus dari server ini. Aplikasi yang sudah ada tetap dapat di-deploy, karena secret-nya sudah tersimpan di repositori.",
  cloudflare:
    "Token dihapus dari server ini, dan domain yang diatur otomatis menjadi manual. Catatan DNS yang sudah ada tidak dihapus.",
  storage:
    "Kunci akses dihapus dari server ini, dan pencadangan otomatis berhenti. Cadangan yang sudah ada tetap berada di penyimpanan Anda dan hanya dapat dibuka dengan kunci privatnya.",
};

type Ended = {
  kind: AccountKind;
  settingsUrl?: string | null;
  affected?: string[];
};

/** `reload` = read the connection state of the calling page again. */
export function useAccounts(reload: () => void) {
  const toast = useToast();
  const confirm = useConfirm();
  const [failure, setFailure] = useState<{ kind: AccountKind; at: string; reason: string } | null>(
    null,
  );
  /** One per account: a later disconnect must not hide what is still to be done for another. */
  const [ended, setEnded] = useState<Partial<Record<AccountKind, Ended>>>({});

  const test = async (kind: AccountKind) => {
    await withToast(
      toast,
      {
        loading: `Menguji ${ACCOUNT[kind]}…`,
        success: `${ACCOUNT[kind]} berfungsi`,
        failure: `Tes ${ACCOUNT[kind]} gagal`,
      },
      async () => {
        const { ok, problem, at } = await testConnection(kind);
        if (ok) return;
        const reason = problem ?? "tidak ada keterangan";
        setFailure({ kind, at, reason });
        throw new Error(reason);
      },
    );
    reload();
  };

  const remove = (kind: AccountKind) =>
    confirm({
      title: `Putuskan ${ACCOUNT[kind]}?`,
      text: CONSEQUENCE[kind],
      action: "Putuskan",
      danger: true,
      code: true,
      run: async ({ code }) => {
        try {
          const { settingsUrl, affected } = await disconnect(kind, code);
          setEnded((others) => ({ ...others, [kind]: { kind, settingsUrl, affected } }));
          toast.show({ tone: "ok", title: `${ACCOUNT[kind]} telah diputuskan` });
        } catch (error) {
          if (!answerLost(error)) throw error;
          throw new ActionProblem(
            "Jawaban server tidak diterima. Periksa statusnya di halaman ini sebelum mencoba lagi.",
            { unsure: true },
          );
        } finally {
          reload();
        }
      },
    });

  return {
    test,
    remove,
    ended: Object.values(ended).map((one) => <EndedNotice key={one.kind} ended={one} />),
    /** Why the last test failed, if it ran on this page. */
    reasonOf: (kind: AccountKind, lastTest: LastTest) =>
      failure?.kind === kind && failure.at === lastTest?.at ? failure.reason : null,
  };
}

/** What the user still has to do after disconnecting; null = nothing. */
function EndedNotice({ ended: { kind, settingsUrl, affected = [] } }: { ended: Ended }) {
  if (kind === "github")
    return (
      <Notice
        status="off"
        title="GitHub App masih ada di akun GitHub Anda"
        action={
          settingsUrl ? (
            <Outside className="btn sm" href={settingsUrl}>
              Hapus di GitHub
            </Outside>
          ) : undefined
        }
      >
        {settingsUrl
          ? "App tersebut tidak lagi terhubung dengan server ini dan dapat dihapus."
          : "Hapus App tersebut di GitHub › Settings › Developer settings › GitHub Apps."}
      </Notice>
    );
  if (affected.length === 0) return null;
  return (
    <Notice status="off" title="Domain berikut sekarang diatur manual">
      {joinWords(affected)}. Jika alamat server berubah, perbarui catatan DNS-nya sendiri.
    </Notice>
  );
}

export function TestButton({
  kind,
  onTest,
}: {
  kind: AccountKind;
  onTest: (kind: AccountKind) => Promise<void>;
}) {
  const [testing, setTesting] = useState(false);
  return (
    <button
      type="button"
      className="btn sm"
      disabled={testing}
      onClick={async () => {
        setTesting(true);
        await onTest(kind);
        setTesting(false);
      }}
    >
      Tes koneksi<span className="sr-only"> {ACCOUNT[kind]}</span>
    </button>
  );
}

export function RemoveButton({
  kind,
  onRemove,
}: {
  kind: AccountKind;
  onRemove: (kind: AccountKind) => void;
}) {
  return (
    <button
      type="button"
      className="btn sm risk"
      aria-label={`Putuskan ${ACCOUNT[kind]}`}
      onClick={() => onRemove(kind)}
    >
      Putuskan
    </button>
  );
}
