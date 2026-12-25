import { getNewerTools, installNewerTools } from "../../api";
import type { NewerVersion } from "../../lib/database-words";
import { useSession } from "../../session";
import { Notice } from "../../ui/controls";
import { useConfirm } from "../../ui/dialog";
import { useJob, useJobsEnded } from "../../ui/jobs";
import { useLive } from "../app/use-live";

const nothing = async () => ({});

/** `version` if its tools are known to be missing. Asked again, because a manager may install them meanwhile. */
export function useMissingTools(version: NewerVersion | null): NewerVersion | null {
  const { data, reload } = useLive<Awaited<ReturnType<typeof getNewerTools>>>(
    version === null ? nothing : getNewerTools,
    version === null ? null : 15_000,
  );
  useJobsEnded(reload);
  return version !== null && data?.[version] === false ? version : null;
}

/**
 * The programs for a newer PostgreSQL, only where something needs them: a job that failed without them, or a tested server
 * of that version. For managers; the text of the engine tells others whom to ask.
 */
export function NewerTools({ version }: { version: NewerVersion }) {
  const { session } = useSession();
  return session.role === "manager" ? <Offer version={version} /> : null;
}

function Offer({ version }: { version: NewerVersion }) {
  const { data, reload } = useLive(getNewerTools, null);
  useJobsEnded(reload);
  const { begin, jobs } = useJob();
  const confirm = useConfirm();
  const installed = data?.[version];
  // Not known, or an engine that cannot install them.
  if (installed === undefined) return null;
  const name = `alat PostgreSQL ${version}`;
  if (installed)
    return (
      <div className="app-stale">
        <Notice status="ok" title={`Alat PostgreSQL ${version} sudah terpasang`}>
          Coba lagi yang tadi gagal.
        </Notice>
      </div>
    );
  return (
    <div className="app-stale">
      <Notice
        status="warn"
        title={`Diperlukan ${name}`}
        action={
          <button
            type="button"
            className="btn sm"
            disabled={jobs.length > 0}
            onClick={() =>
              confirm({
                title: `Pasang ${name}?`,
                text: "Program ini diunduh dari repositori resmi PostgreSQL dan dipasang di server. Layanan database yang berjalan tidak berubah.",
                action: "Pasang",
                code: true,
                run: async ({ code }) => {
                  await begin(installNewerTools(version, code));
                },
              })
            }
          >
            Pasang {name}
          </button>
        }
      >
        Program bawaan Ubuntu tidak dapat membaca PostgreSQL {version}.
      </Notice>
    </div>
  );
}
