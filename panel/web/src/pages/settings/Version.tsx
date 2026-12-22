import { getVersion } from "../../api";
import { hasUpdate } from "../../lib/version";
import { Card, Pill } from "../../ui/controls";
import { CopyButton } from "../../ui/copy";
import { useLive } from "../app/use-live";
import { RetryNotice } from "../Backups";

const REPO = "https://github.com/dodi345/shiplite";
/** Sama dengan INSTALL di engine/lib/panel.js. */
const UPDATE = `curl -fsSL ${REPO}/releases/latest/download/shiplite-install.sh | sudo bash`;

export function VersionTab() {
  const { data, error, loading, reload } = useLive(getVersion, null);
  const stale = error !== null && (
    <div className="tab-notice">
      <RetryNotice title="Versi tidak dapat diperiksa" reason={error} onRetry={reload} />
    </div>
  );
  if (!data) return stale || <p className="page-state">Memeriksa versi…</p>;
  const { version, commit, latest } = data;
  const update = hasUpdate(version, latest);
  const status = update
    ? `Versi ${latest} telah tersedia.`
    : version === null
      ? "Dijalankan langsung dari kode sumber, bukan dari rilis."
      : latest === null
        ? "Rilis terbaru tidak dapat diperiksa. Coba lagi beberapa saat lagi."
        : "Ini versi terbaru.";
  return (
    <>
      {stale}
      <Card
        title={version === null ? "Shiplite" : `Shiplite ${version}`}
        text={status}
        actions={
          update ? (
            <Pill status="warn">Ada pembaruan</Pill>
          ) : (
            <button
              type="button"
              className="btn sm"
              aria-disabled={loading}
              onClick={() => loading || reload()}
            >
              {loading ? "Memeriksa…" : "Periksa lagi"}
            </button>
          )
        }
        footer={
          <>
            <a
              href={latest === null ? `${REPO}/releases` : `${REPO}/releases/tag/v${latest}`}
              target="_blank"
              rel="noreferrer"
            >
              {latest === null ? "Lihat semua rilis" : `Catatan rilis ${latest}`}
            </a>
            {commit && <span className="mono">{commit.slice(0, 7)}</span>}
          </>
        }
        pad
      >
        {update && (
          <>
            <p>Jalankan perintah berikut di terminal server untuk memperbarui:</p>
            <div className="command">
              <code>{UPDATE}</code>
              <CopyButton what="Perintah" value={UPDATE} />
            </div>
            <p className="dim sm-t">
              Aplikasi yang sedang berjalan tidak dihentikan. Panel terputus selama beberapa detik.
            </p>
          </>
        )}
      </Card>
    </>
  );
}
