import { useState } from "react";
import { type AlertsInfo, api } from "../api";
import { useRemote } from "../chart";
import { Card, Empty, LevelPill, levelTone, PageState, Pill, ToneIcon } from "../components";
import { ago, dateTime, durationBetween } from "../format";
import { IconSend } from "../icons";
import { useOverview } from "../overview";
import { useToast, withToast } from "../toast";

type Channel = "discord" | "telegram";
const CHANNEL_LABEL: Record<Channel, string> = { discord: "Discord", telegram: "Telegram" };

export function AlertsPage() {
  const { data, error, reload } = useRemote<AlertsInfo>("/api/alerts", 30_000);
  const overview = useOverview();
  const [sending, setSending] = useState<Channel | null>(null);
  const toast = useToast();

  if (!data) return <PageState error={error} />;

  const sendTest = async (channel: Channel) => {
    setSending(channel);
    await withToast(
      toast,
      {
        loading: `Mengirim pesan tes ke ${CHANNEL_LABEL[channel]}…`,
        success: `Pesan tes terkirim ke ${CHANNEL_LABEL[channel]}`,
        failure: `Pesan tes ke ${CHANNEL_LABEL[channel]} gagal`,
      },
      () => api("POST", "/api/alerts/test", { channel }),
    );
    setSending(null);
    reload();
    overview.reload();
  };

  const testButton = (channel: Channel, enabled: boolean) => (
    <button
      type="button"
      className="btn sm"
      onClick={() => sendTest(channel)}
      disabled={sending !== null || !enabled}
    >
      <IconSend />
      {sending === channel ? "Mengirim…" : "Kirim pesan tes"}
    </button>
  );

  return (
    <>
      <section className="channels" aria-label="Kanal pemberitahuan">
        <div className="card channel">
          <div className="channel-head">
            <span className="channel-name">Discord</span>
            {data.discord === "on" ? (
              <Pill tone="ok">Aktif</Pill>
            ) : (
              <Pill tone="warn">Belum diatur</Pill>
            )}
          </div>
          <p className="channel-text">
            {data.discord === "on"
              ? "Peringatan dan ringkasan harian (08:00) dikirim ke channel webhook."
              : "Isi DISCORD_WEBHOOK_URL lewat sudo shiplite env panel, lalu restart panel."}
            {data.unsent > 0 && ` ${data.unsent} pesan menunggu dikirim ulang.`}
          </p>
          {testButton("discord", data.discord === "on")}
        </div>

        {/* Telegram opsional: kartu hanya tampil kalau env Telegram diisi. */}
        {data.telegram !== "off" && (
          <div className="card channel">
            <div className="channel-head">
              <span className="channel-name">Telegram</span>
              {data.telegram === "on" ? (
                <Pill tone="ok">Aktif</Pill>
              ) : (
                <Pill tone="warn">Chat belum diatur</Pill>
              )}
            </div>
            <p className="channel-text">
              {data.telegram === "on"
                ? "Peringatan juga dikirim ke chat Telegram."
                : "Token bot ada, TELEGRAM_CHAT_ID belum diisi."}
            </p>
            {testButton("telegram", data.telegram === "on")}
          </div>
        )}

        <div className="card channel">
          <div className="channel-head">
            <span className="channel-name">Heartbeat</span>
            {!data.heartbeat.configured ? (
              <Pill tone="warn">Belum diatur</Pill>
            ) : data.heartbeat.error ? (
              <Pill tone="bad">Gagal</Pill>
            ) : (
              <Pill tone="ok">Aktif</Pill>
            )}
          </div>
          <p className="channel-text">
            {!data.heartbeat.configured
              ? "Isi HEALTHCHECKS_PING_URL supaya Healthchecks.io memberi tahu kalau seluruh server mati."
              : data.heartbeat.error
                ? data.heartbeat.error
                : `Ping ke Healthchecks.io tiap 5 menit. Terakhir ${ago(data.heartbeat.okAt)}.`}
          </p>
        </div>

        <div className="card channel">
          <div className="channel-head">
            <span className="channel-name">Pemantauan</span>
            {data.lastTickAt ? <Pill tone="ok">Berjalan</Pill> : <Pill tone="warn">Menunggu</Pill>}
          </div>
          <p className="channel-text">
            {data.lastTickAt
              ? `Server, app, dan sertifikat dicek tiap menit. Putaran terakhir ${ago(data.lastTickAt)}.`
              : "Putaran pertama berjalan beberapa detik setelah panel start."}
          </p>
        </div>
      </section>

      <Card
        title="Aktif"
        description="Masalah yang belum pulih. Notifikasi dikirim sekali saat muncul dan sekali saat pulih."
        flush
      >
        {data.open.length === 0 ? (
          <Empty tone="ok" title="Tidak ada peringatan aktif" />
        ) : (
          <ul className="alert-list">
            {data.open.map((alert) => (
              <li key={alert.id} className="alert-item">
                <ToneIcon
                  tone={levelTone(alert.level)}
                  className={`status-icon ${levelTone(alert.level)}`}
                />
                <div>
                  <p className="alert-title">{alert.title}</p>
                  {alert.detail && <p className="cell-sub">{alert.detail}</p>}
                  <p className="cell-sub">
                    Sejak {ago(alert.openedAt)} · {dateTime(alert.openedAt)}
                  </p>
                </div>
              </li>
            ))}
          </ul>
        )}
      </Card>

      <Card title="Riwayat" description="100 kejadian terakhir (disimpan 90 hari)" flush>
        {data.recent.length === 0 ? (
          <Empty title="Belum ada peringatan" />
        ) : (
          <div className="table-wrap">
            <table className="table">
              <thead>
                <tr>
                  <th>Waktu</th>
                  <th>Tingkat</th>
                  <th>Peringatan</th>
                  <th>Selesai</th>
                </tr>
              </thead>
              <tbody>
                {data.recent.map((alert) => (
                  <tr key={alert.id}>
                    <td className="nowrap">{dateTime(alert.openedAt)}</td>
                    <td>
                      <LevelPill level={alert.level} />
                    </td>
                    <td>
                      {alert.title}
                      {alert.detail && <div className="cell-sub">{alert.detail}</div>}
                    </td>
                    <td className="nowrap">
                      {alert.kind === "event" ? (
                        <span className="muted">Kejadian sekali</span>
                      ) : alert.resolvedAt ? (
                        <>Pulih setelah {durationBetween(alert.openedAt, alert.resolvedAt)}</>
                      ) : (
                        <Pill tone="bad">Masih aktif</Pill>
                      )}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </Card>
    </>
  );
}
