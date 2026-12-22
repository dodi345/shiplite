import type { AppDetail, Deployment } from "../../api";
import { ago, commitUrl, dateTime } from "../../format";
import { Card, Empty, Pill, type Status, Tick } from "../../ui/controls";
import { versionTitle } from "./actions";

const RESULT: Record<string, { status: Status; text: string }> = {
  ok: { status: "ok", text: "" },
  failed: { status: "bad", text: "" },
  rollback: { status: "off", text: "Dikembalikan ke versi ini" },
};

/** Kode versi pendek, dengan tautan ke commit jika repositorinya diketahui. */
export function CommitCode({ version }: { version: { sha: string; repository?: string } }) {
  const url = commitUrl(version);
  const code = <code>{version.sha.slice(0, 7)}</code>;
  if (!url) return code;
  return (
    <a className="app-commit" href={url} target="_blank" rel="noreferrer">
      {code}
      <span className="sr-only"> (lihat commit di GitHub, tab baru)</span>
    </a>
  );
}

export function DeploymentsTab({
  app,
  busy,
  onRollback,
}: {
  app: AppDetail;
  busy: boolean;
  onRollback: () => void;
}) {
  if (app.history.length === 0)
    return (
      <Card>
        <Empty title="Belum ada deployment">
          Deployment akan ditampilkan di sini setelah push pertama ke branch main.
        </Empty>
      </Card>
    );
  const entries = [...app.history].reverse();
  /** Satu versi dapat muncul beberapa kali; penanda dan tombolnya hanya di baris terbarunya. */
  const newest = (release: string | undefined) =>
    entries.find((entry) => entry.release === release && entry.result !== "failed");
  const active = newest(app.current?.release);
  const previous = newest(app.previous?.release);
  const mark = (entry: Deployment) => {
    if (entry.result === "failed") return <Pill status="bad">Gagal</Pill>;
    if (entry === active) return <Pill status="ok">Sedang digunakan</Pill>;
    if (entry !== previous) return null;
    return (
      <button type="button" className="btn sm" disabled={busy} onClick={onRollback}>
        Gunakan versi ini
      </button>
    );
  };
  return (
    <Card
      title="Riwayat deployment"
      text={`${
        app.name === "panel"
          ? "Panel diperbarui dari paket rilis Shiplite."
          : "Setiap push ke branch main menghasilkan versi baru."
      } 20 yang terakhir ditampilkan.`}
    >
      <ul className="list">
        {entries.map((entry) => {
          const { status, text } = RESULT[entry.result] ?? { status: "off", text: entry.result };
          return (
            <li key={`${entry.at}-${entry.release}`}>
              <Tick status={status} />
              <div className="app-entry">
                <strong>{versionTitle(entry)}</strong>
                <span className="dim sm-t">
                  <CommitCode version={entry} />{" "}
                  <time dateTime={entry.at} title={dateTime(entry.at)}>
                    {ago(entry.at)}
                  </time>
                  {text && `. ${text}`}
                </span>
                {entry.error && <span className="sm-t">{entry.error}</span>}
              </div>
              {mark(entry)}
            </li>
          );
        })}
      </ul>
    </Card>
  );
}
