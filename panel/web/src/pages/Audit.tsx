import type { AuditEntry } from "../api";
import { useRemote } from "../chart";
import { Card, Empty, PageState, Pill } from "../components";
import { dateTime } from "../format";

const ACTIONS: Record<string, string> = {
  login: "Masuk",
  logout: "Keluar",
  restart: "Restart",
  rollback: "Rollback",
  "env-set": "Ubah env",
  "env-unset": "Hapus env",
  "telegram-test": "Tes Telegram",
  "discord-test": "Tes Discord",
};

export function AuditPage() {
  const { data, error } = useRemote<AuditEntry[]>("/api/audit?limit=300", 60_000);
  if (!data) return <PageState error={error} />;

  return (
    <Card
      title="Catatan aktivitas"
      description="Semua login dan aksi di panel (300 terakhir). Nilai env tidak pernah dicatat."
      flush
    >
      {data.length === 0 ? (
        <Empty title="Belum ada aktivitas" />
      ) : (
        <div className="table-wrap">
          <table className="table stack-table">
            <thead>
              <tr>
                <th>Waktu</th>
                <th>Pengguna</th>
                <th>Aksi</th>
                <th>Hasil</th>
              </tr>
            </thead>
            <tbody>
              {data.map((entry) => (
                <tr key={entry.id}>
                  <td className="nowrap">{dateTime(entry.at)}</td>
                  <td data-label="Pengguna">
                    {entry.username ?? <span className="muted">tidak dikenal</span>}
                    <div className="cell-sub">
                      {[entry.cfEmail, entry.ip].filter(Boolean).join(" · ") || "-"}
                    </div>
                  </td>
                  <td data-label="Aksi">
                    {ACTIONS[entry.action] ?? entry.action}{" "}
                    {entry.target && <span className="tag mono">{entry.target}</span>}
                  </td>
                  <td data-label="Hasil">
                    {entry.ok ? <Pill tone="ok">Berhasil</Pill> : <Pill tone="bad">Gagal</Pill>}
                    {entry.detail && <div className="cell-sub">{entry.detail}</div>}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </Card>
  );
}
