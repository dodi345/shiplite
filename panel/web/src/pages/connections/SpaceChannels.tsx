import { useCallback, useState } from "react";
import {
  type Connections,
  errorText,
  getSpaceNotifications,
  type NotificationValues,
  type SpaceNotifications,
  saveSpaceNotifications,
  testSpaceNotification,
} from "../../api";
import { channelCards, startsClosed, usesServerText } from "../../lib/space-channels";
import { useSession } from "../../session";
import { useToast, withToast } from "../../toast";
import { Card } from "../../ui/controls";
import { useConfirm } from "../../ui/dialog";
import type { Save } from "../../ui/notify-save";
import { useLive } from "../app/use-live";
import { RetryNotice } from "../Backups";
import {
  CHANNEL,
  type Channel,
  Channels,
  channelWords,
  RemoveButton,
  TestButton,
  ValuesDialog,
} from "./Notifications";
import { ConnectionRow } from "./Row";

const none = () => Promise.resolve(null);

/** Channels of the server for managers in the main space, and of the active space on a shared server. */
export function NotificationsTab({
  connections,
  onTested,
  onSaved,
  onSaving,
}: {
  connections: Connections | null;
  onTested: () => void;
  onSaved: () => void;
  /** Stable. The panel restarts while true: only for the channels of the server. */
  onSaving: (saving: boolean) => void;
}) {
  const { session, space } = useSession();
  const cards = channelCards(session, space?.id ?? "");
  const [restarting, setRestarting] = useState(false);
  const { data, error, reload } = useLive(cards.own ? getSpaceNotifications : none, 60_000);
  const serverSaving = useCallback(
    (saving: boolean) => {
      setRestarting(saving);
      onSaving(saving);
    },
    [onSaving],
  );
  // `connections` tells about the channels this space uses: the other card must not show their last test as its own.
  const ownInUse = data !== null && !data.usesServer;
  return (
    <>
      {cards.server && (
        <Channels
          connections={ownInUse ? null : connections}
          shared={session.shared}
          onTested={onTested}
          onSaved={onSaved}
          onSaving={serverSaving}
        />
      )}
      {cards.own && error !== null && !restarting && (
        <div className="tab-notice">
          <RetryNotice title="Saluran ruang tidak dapat dimuat" reason={error} onRetry={reload} />
        </div>
      )}
      {cards.own && data && space && (
        <SpaceChannels
          name={space.name}
          settings={data}
          connections={connections}
          disabled={restarting}
          onTested={onTested}
          onSaved={() => {
            reload();
            onTested();
            onSaved();
          }}
        />
      )}
      {cards.own && !cards.server && !data && error === null && (
        <p className="page-state">Memuat…</p>
      )}
    </>
  );
}

/** Discord and Telegram of one space. They work at once: the panel does not restart. */
function SpaceChannels({
  name,
  settings,
  connections,
  disabled,
  onTested,
  onSaved,
}: {
  name: string;
  settings: SpaceNotifications;
  connections: Connections | null;
  disabled: boolean;
  onTested: () => void;
  onSaved: () => void;
}) {
  const [opened, setOpened] = useState(false);
  const [editing, setEditing] = useState<Channel | null>(null);
  /** Why the last test on this page failed; the server keeps only its time and result. */
  const [reasons, setReasons] = useState<Partial<Record<Channel, string | null>>>({});
  const toast = useToast();
  const confirm = useConfirm();
  const { telegram, discord, chatId, usesServer } = settings;
  const title = `Saluran ruang ${name}`;

  if (startsClosed(settings) && !opened)
    return (
      <Card
        title={title}
        text={usesServerText(connections)}
        actions={
          <button
            type="button"
            className="btn sm"
            disabled={disabled}
            onClick={() => setOpened(true)}
          >
            Atur saluran sendiri
          </button>
        }
      />
    );

  const save: Save = async (values, { code }) => {
    await saveSpaceNotifications(values, code);
    toast.show({ tone: "ok", title: "Pengaturan tersimpan" });
    setReasons({});
    onSaved();
  };
  const remove = (channel: Channel, text: string, values: NotificationValues) =>
    confirm({
      title: `Putuskan ${CHANNEL[channel]}?`,
      text,
      action: "Putuskan",
      danger: true,
      code: true,
      run: (input) => save(values, input),
    });
  const sendTest = (channel: Channel) => {
    const keep = (reason: string | null) =>
      setReasons((others) => ({ ...others, [channel]: reason }));
    keep(null);
    return withToast(
      toast,
      {
        loading: `Mengirim pesan uji ke ${CHANNEL[channel]}…`,
        success: `Pesan uji telah dikirim ke ${CHANNEL[channel]}`,
        failure: `Pesan uji ke ${CHANNEL[channel]} gagal dikirim`,
      },
      () =>
        testSpaceNotification(channel).catch((error: unknown) => {
          keep(errorText(error));
          throw error;
        }),
    ).then(onTested);
  };
  const row = (
    channel: Channel,
    state: "off" | "no-chat" | "on",
    text: string,
    removal: NotificationValues,
  ) => (
    <ConnectionRow
      mark={channel}
      name={CHANNEL[channel]}
      words={
        state === "no-chat"
          ? {
              status: "warn",
              label: "Belum selesai",
              text: "Token bot sudah tersimpan, tetapi chat ID belum diisi.",
            }
          : channelWords(
              state === "on",
              text,
              usesServer ? null : (connections?.[channel].lastTest ?? null),
              reasons[channel] ?? null,
            )
      }
    >
      {state === "on" && <TestButton channel={channel} disabled={disabled} onTest={sendTest} />}
      <button
        type="button"
        className="btn sm"
        aria-label={`${state === "off" ? "Hubungkan" : "Ubah"} ${CHANNEL[channel]}`}
        disabled={disabled}
        onClick={() => setEditing(channel)}
      >
        {state === "off" ? "Hubungkan" : "Ubah"}
      </button>
      {state !== "off" && (
        <RemoveButton
          name={CHANNEL[channel]}
          disabled={disabled}
          onClick={() =>
            remove(
              channel,
              state === "on"
                ? `Peringatan ruang ${name} tidak lagi dikirim ke ${CHANNEL[channel]} ini.`
                : "Token bot yang tersimpan akan dihapus.",
              removal,
            )
          }
        />
      )}
    </ConnectionRow>
  );

  return (
    <>
      <Card
        title={title}
        text="Tujuan peringatan tentang aplikasi di ruang ini."
        footer={
          <span>
            {usesServer
              ? usesServerText(connections)
              : discord === "on" || telegram === "on"
                ? "Nilai yang tersimpan tidak pernah ditampilkan lagi."
                : "Peringatan saat ini hanya tampil di panel. Hubungkan satu saluran agar Anda segera mengetahuinya."}
          </span>
        }
      >
        <ul className="list">
          {row("discord", discord, "Dikirim ke satu kanal di server Discord Anda.", {
            DISCORD_WEBHOOK_URL: "",
          })}
          {row(
            "telegram",
            telegram,
            `Dikirim oleh bot Anda ke satu percakapan${chatId === null ? "" : ` (${chatId})`}.`,
            { TELEGRAM_BOT_TOKEN: "", TELEGRAM_CHAT_ID: "" },
          )}
        </ul>
      </Card>
      {editing !== null && (
        <ValuesDialog
          key={editing}
          what={editing}
          test={testSpaceNotification}
          save={save}
          onClose={() => setEditing(null)}
        />
      )}
    </>
  );
}
