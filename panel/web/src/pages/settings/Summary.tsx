import { useState } from "react";
import { Link } from "react-router";
import { getNotifications, type Notifications } from "../../api";
import { summaryChanges, summaryText, zoneOptions } from "../../lib/summary";
import { Card, Field } from "../../ui/controls";
import { FieldProblem, FormDialog } from "../../ui/form-dialog";
import { type Save, SaveState, useNotificationSave } from "../../ui/notify-save";
import { useLive } from "../app/use-live";
import { RetryNotice } from "../Backups";

/** Time and time zone of the daily summary. Its channels are set on the Sambungan page. */
export function SummaryTab() {
  const { data, error, reload } = useLive(getNotifications, 60_000);
  const [editing, setEditing] = useState(false);
  const { saving, result, save } = useNotificationSave(reload);
  // While the panel restarts, SaveState already explains the lost connection.
  const stale = error !== null && !saving && (
    <div className="tab-notice">
      <RetryNotice title="Pengaturan tidak dapat dimuat" reason={error} onRetry={reload} />
    </div>
  );
  if (!data) return stale || <p className="page-state">Memuat…</p>;
  const connected = data.discord === "on" || data.telegram === "on";
  return (
    <>
      <SaveState saving={saving} result={result} last={data.lastSave} />
      {stale}
      <Card
        title="Ringkasan harian"
        text="Keadaan server dan aplikasi, dikirim sekali sehari ke saluran notifikasi Anda."
        footer={
          <>
            <span>
              {connected
                ? "Zona waktu ini juga dipakai untuk waktu di setiap pesan."
                : "Belum ada saluran yang terhubung, jadi ringkasan belum dikirim."}
            </span>
            <Link className="btn sm" to="/connections/notifications">
              Atur saluran
            </Link>
          </>
        }
      >
        <ul className="list">
          <li>
            <div>
              <strong>Waktu pengiriman</strong>
              <p className="dim">{summaryText(data)}</p>
            </div>
            <div className="acts">
              <button
                type="button"
                className="btn sm"
                aria-label="Atur waktu ringkasan harian"
                disabled={saving}
                onClick={() => setEditing(true)}
              >
                Atur waktu
              </button>
            </div>
          </li>
        </ul>
      </Card>
      {editing && <SummaryDialog stored={data} save={save} onClose={() => setEditing(false)} />}
    </>
  );
}

function SummaryDialog({
  stored,
  save,
  onClose,
}: {
  stored: Notifications;
  save: Save;
  onClose: () => void;
}) {
  const zones = zoneOptions(stored.timezone, Intl.DateTimeFormat().resolvedOptions().timeZone);
  const [time, setTime] = useState(stored.summaryTime ?? "08:00");
  const [zone, setZone] = useState(stored.timezone);
  const [off, setOff] = useState(stored.summaryTime === null);
  const changes = summaryChanges(stored, { off, time, zone });
  return (
    <FormDialog
      title="Atur ringkasan harian"
      text="Panel dimulai ulang untuk menerapkannya."
      action="Simpan"
      code
      check={() => {
        if (!off && !/^\d{2}:\d{2}$/.test(time)) throw new FieldProblem("time", "Isi jamnya.");
        if (Object.keys(changes).length === 0)
          throw new FieldProblem("time", "Belum ada yang diubah.");
      }}
      run={(input) => save(changes, input)}
      onClose={onClose}
    >
      {(field) => (
        <>
          <label className="c">
            <input type="checkbox" checked={off} onChange={(e) => setOff(e.target.checked)} />
            <span>Jangan kirim ringkasan harian</span>
          </label>
          {!off && (
            <div className="pair">
              <Field label="Jam">
                <input
                  type="time"
                  value={time}
                  onChange={(event) => setTime(event.target.value)}
                  {...field("time")}
                />
              </Field>
              <Field label="Zona waktu">
                <select value={zone} onChange={(event) => setZone(event.target.value)}>
                  {zones.map(([value, label]) => (
                    <option key={value} value={value}>
                      {label}
                    </option>
                  ))}
                </select>
              </Field>
            </div>
          )}
        </>
      )}
    </FormDialog>
  );
}
