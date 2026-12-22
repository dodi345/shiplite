import { useCallback, useState } from "react";
import { type AppDetail, getLogs, type LogEntry } from "../../api";
import { IconRefresh } from "../../icons";
import { stripAnsi } from "../../lib/ansi";
import { Card, Empty, Notice } from "../../ui/controls";
import { CopyButton } from "../../ui/copy";
import { LogBox } from "../../ui/job-log";
import { useLive } from "./use-live";

const EVERY_MS = 5_000;
const LINES = [100, 200, 500, 1000];

const today = () => new Date().toDateString();
/** Jam saja untuk hari ini; dengan tanggal untuk yang lebih lama. */
function timeOf(iso: string): string {
  const date = new Date(iso);
  const time = date.toLocaleTimeString("id-ID");
  if (date.toDateString() === today()) return time;
  return `${date.toLocaleDateString("id-ID", { day: "2-digit", month: "short" })} ${time}`;
}
const toText = (entries: LogEntry[]) =>
  entries.map(({ time, message }) => `${timeOf(time)}  ${message}`).join("\n");

export function LogsTab({ app }: { app: AppDetail }) {
  const [source, setSource] = useState("");
  const [lines, setLines] = useState(200);
  const [filter, setFilter] = useState("");
  const [auto, setAuto] = useState(false);
  const { name } = app;
  const load = useCallback(async () => {
    const entries = await getLogs(name, lines, source || undefined);
    return {
      source,
      entries: entries.map((entry) => ({ ...entry, message: stripAnsi(entry.message) })),
    };
  }, [name, lines, source]);
  const { data, error, loading, reload } = useLive(load, auto ? EVERY_MS : null);

  // Jawaban untuk sumber sebelumnya tidak ditampilkan sebagai milik sumber yang baru dipilih.
  const entries = data?.source === source ? data.entries : null;
  const needle = filter.trim().toLowerCase();
  const shown = (entries ?? []).filter(({ message }) => message.toLowerCase().includes(needle));

  if (!app.current)
    return (
      <Card>
        <Empty title="Belum ada log">
          Log akan ditampilkan di sini setelah deployment pertama berjalan.
        </Empty>
      </Card>
    );
  return (
    <Card
      title="Log"
      text="Yang terbaru di bawah."
      actions={
        <>
          {shown.length > 0 && <CopyButton what="Log" value={toText(shown)} />}
          <button type="button" className="btn sm" onClick={reload} aria-disabled={loading}>
            <IconRefresh className={loading ? "turn" : undefined} />
            Muat ulang
          </button>
        </>
      }
    >
      <div>
        <div className="tools app-log-tools">
          {app.workers.length > 0 && (
            <select
              aria-label="Sumber log"
              value={source}
              onChange={(event) => setSource(event.target.value)}
            >
              <option value="">Aplikasi</option>
              {app.workers.map((worker) => (
                <option key={worker} value={worker}>
                  Worker {worker}
                </option>
              ))}
            </select>
          )}
          <select
            aria-label="Jumlah baris"
            value={lines}
            onChange={(event) => setLines(Number(event.target.value))}
          >
            {LINES.map((count) => (
              <option key={count} value={count}>
                {count.toLocaleString("id-ID")} baris
              </option>
            ))}
          </select>
          <input
            type="search"
            className="search"
            aria-label="Cari di log"
            placeholder="Cari di log"
            value={filter}
            onChange={(event) => setFilter(event.target.value)}
          />
          <label className="c">
            <input
              type="checkbox"
              checked={auto}
              onChange={(event) => setAuto(event.target.checked)}
            />
            Perbarui otomatis
          </label>
        </div>
        {error && (
          <div className="pad">
            <Notice status="bad" title="Log tidak dapat dimuat">
              {error}
            </Notice>
          </div>
        )}
        <LogBox label="Isi log" content={entries}>
          {shown.length === 0 && (
            <span className="dim">
              {entries === null
                ? error
                  ? "Tidak ada yang dapat ditampilkan."
                  : "Membaca log…"
                : needle
                  ? "Tidak ada baris yang cocok. Ubah kata kunci."
                  : "Belum ada log."}
            </span>
          )}
          {shown.map(({ time, message, priority }, index) => (
            // Baris log tidak punya id; urutannya hanya berubah saat seluruh isinya diganti.
            // biome-ignore lint/suspicious/noArrayIndexKey: lihat di atas
            <span key={index} className={priority <= 3 ? "log-bad" : undefined}>
              <span className="dim">{timeOf(time)}</span>
              {"  "}
              {priority <= 3 && <strong>Kesalahan: </strong>}
              {`${message}\n`}
            </span>
          ))}
        </LogBox>
      </div>
    </Card>
  );
}
