import { type ReactNode, useEffect, useRef, useState } from "react";
import {
  type AlertsInfo,
  api,
  type Connections,
  errorText,
  getConnections,
  getNotifications,
  type LastTest,
  type NotificationKey,
  type Notifications,
  type NotificationValues,
  testNotification,
} from "../../api";
import { ago, sentence } from "../../format";
import { valuesProblem } from "../../lib/channel-values";
import { testText, type Words } from "../../lib/connection-words";
import { useToast, withToast } from "../../toast";
import { Card, Crumb, Field, PageHead, Spinner } from "../../ui/controls";
import { useConfirm } from "../../ui/dialog";
import { FieldProblem, FormDialog } from "../../ui/form-dialog";
import { type Save, SaveState, useNotificationSave } from "../../ui/notify-save";
import { useLive } from "../app/use-live";
import { RetryNotice } from "../Backups";
import { ConnectionRow } from "./Row";

type Channel = "discord" | "telegram";
type Editing = Channel | "heartbeat";
type Input = {
  key: NotificationKey;
  label: string;
  hint?: string;
  placeholder?: string;
  secret?: boolean;
};
type Form = {
  title: string;
  text?: string;
  /** Shown above the values: what has to be done before the test can work. */
  steps?: ReactNode[];
  inputs: Input[];
};
const FORMS: Record<Editing, Form> = {
  discord: {
    title: "Hubungkan Discord",
    text: "Di Discord, buka Edit Channel › Integrations › Webhooks, buat webhook baru, lalu salin URL-nya.",
    inputs: [
      {
        key: "DISCORD_WEBHOOK_URL",
        label: "URL webhook",
        placeholder: "https://discord.com/api/webhooks/…",
        secret: true,
      },
    ],
  },
  telegram: {
    title: "Hubungkan Telegram",
    steps: [
      <>
        Buat bot di <strong>@BotFather</strong>, lalu salin tokennya.
      </>,
      <>
        Buka bot tersebut di Telegram, lalu tekan <strong>Start</strong>. Sebelum itu, bot tidak
        dapat mengirim pesan kepada Anda.
      </>,
      <>
        Kirim pesan ke <strong>@userinfobot</strong> untuk melihat ID akun Anda, lalu isi sebagai
        chat ID.
      </>,
    ],
    inputs: [
      {
        key: "TELEGRAM_BOT_TOKEN",
        label: "Token bot",
        hint: "Diberikan oleh @BotFather.",
        secret: true,
      },
      {
        key: "TELEGRAM_CHAT_ID",
        label: "Chat ID",
        hint: "ID akun Telegram Anda, atau ID grup yang diawali tanda minus.",
      },
    ],
  },
  heartbeat: {
    title: "Hubungkan Healthchecks.io",
    text: "Buat pemeriksaan baru di Healthchecks.io dengan jangka waktu 5 menit, lalu salin Ping URL-nya.",
    inputs: [
      {
        key: "HEALTHCHECKS_PING_URL",
        label: "Ping URL",
        placeholder: "https://hc-ping.com/…",
        secret: true,
      },
    ],
  },
};

const CHANNEL: Record<Channel, string> = { discord: "Discord", telegram: "Telegram" };
type Saved = {
  settings: Notifications;
  /** null = the delivery state could not be read; the settings can still be changed. */
  alerts: AlertsInfo | null;
  problem: string | null;
};

const load = async (): Promise<Saved> => {
  const [settings, sending] = await Promise.all([
    getNotifications(),
    api<AlertsInfo>("GET", "/api/alerts").then(
      (alerts) => ({ alerts, problem: null }),
      (error: unknown) => ({ alerts: null, problem: errorText(error) }),
    ),
  ]);
  return { settings, ...sending };
};

/** A channel is stored only after its test message was sent, so it has worked once even without a later test. */
function channelWords(on: boolean, text: string, lastTest: LastTest, reason: string | null): Words {
  if (!on) return { status: "off", label: "Belum terhubung", text };
  if (lastTest === null) return { status: "ok", label: "Terhubung", text };
  const words = { text: `${text} ${testText(lastTest, reason)}` };
  return lastTest.ok
    ? { ...words, status: "ok", label: "Terhubung" }
    : { ...words, status: "bad", label: "Tes gagal" };
}

function heartbeatWords(on: boolean, heartbeat: AlertsInfo["heartbeat"] | null): Words {
  if (!on)
    return {
      status: "off",
      label: "Belum terhubung",
      text: "Memberi tahu Anda jika seluruh server mati, saat panel ini juga tidak dapat mengirim peringatan. Gratis untuk satu server.",
    };
  if (heartbeat !== null && heartbeat.error !== null)
    return {
      status: "bad",
      label: "Bermasalah",
      text: `Laporan terakhir gagal dikirim: ${sentence(heartbeat.error)}`,
    };
  const last =
    heartbeat === null
      ? ""
      : heartbeat.okAt === null
        ? " Laporan pertama dikirim dalam 5 menit."
        : ` Terakhir ${ago(heartbeat.okAt)}.`;
  return { status: "ok", label: "Terhubung", text: `Melapor setiap 5 menit.${last}` };
}

/**
 * Discord, Telegram and Healthchecks.io. `connections` = last test times, loaded by the page; null = not read yet.
 * `onSaved`: the notice in the shell depends on the connected channels. `onSaving` (stable): the panel restarts while true.
 */
export function Channels({
  connections,
  onTested,
  onSaved,
  onSaving,
}: {
  connections: Connections | null;
  onTested: () => void;
  onSaved: () => void;
  onSaving?: (saving: boolean) => void;
}) {
  const { data, error, reload } = useLive(load, 60_000);
  const [editing, setEditing] = useState<Editing | null>(null);
  /** Why the last test on this page failed; the server keeps only its time and result. */
  const [reasons, setReasons] = useState<Partial<Record<Channel, string | null>>>({});
  const toast = useToast();
  const confirm = useConfirm();
  const { saving, result, save } = useNotificationSave(() => {
    reload();
    onTested();
    onSaved();
  });
  useEffect(() => onSaving?.(saving), [saving, onSaving]);

  // While the panel restarts, SaveState already explains the lost connection.
  const stale = error !== null && !saving && (
    <div className="tab-notice">
      <RetryNotice title="Pengaturan tidak dapat dimuat" reason={error} onRetry={reload} />
    </div>
  );
  if (!data) return stale || <p className="page-state">Memuat…</p>;
  const { settings, alerts, problem: unread } = data;

  const remove = (title: string, text: string, values: NotificationValues) =>
    confirm({
      title,
      text: `${text} Panel dimulai ulang untuk menerapkannya.`,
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
        api("POST", "/api/alerts/test", { channel }).catch((error: unknown) => {
          keep(errorText(error));
          throw error;
        }),
    ).then(() => {
      reload();
      onTested();
    });
  };

  const edit = (what: Editing, name: string, on: boolean) => (
    <button
      type="button"
      className="btn sm"
      aria-label={`${on ? "Ubah" : "Hubungkan"} ${name}`}
      disabled={saving}
      onClick={() => setEditing(what)}
    >
      {on ? "Ubah" : "Hubungkan"}
    </button>
  );
  const { discord, telegram } = settings;

  return (
    <>
      <SaveState saving={saving} result={result} last={settings.lastSave} />
      {stale}
      {unread !== null && error === null && !saving && (
        <div className="tab-notice">
          <RetryNotice
            title="Keadaan pengiriman tidak dapat dibaca"
            reason={unread}
            onRetry={reload}
          />
        </div>
      )}
      <Card
        title="Saluran notifikasi"
        text="Tujuan pengiriman peringatan dan ringkasan harian."
        footer={
          <span>
            {discord === "on" || telegram === "on"
              ? "Nilai yang tersimpan tidak pernah ditampilkan lagi."
              : "Peringatan saat ini hanya tampil di panel. Hubungkan satu saluran agar Anda segera mengetahuinya."}
            {alerts !== null &&
              alerts.unsent > 0 &&
              ` ${alerts.unsent} pesan menunggu dikirim ulang.`}
          </span>
        }
      >
        <ul className="list">
          <ConnectionRow
            mark="discord"
            name="Discord"
            words={channelWords(
              discord === "on",
              "Dikirim ke satu kanal di server Discord Anda.",
              connections?.discord.lastTest ?? null,
              reasons.discord ?? null,
            )}
          >
            {discord === "on" && (
              <TestButton channel="discord" disabled={saving} onTest={sendTest} />
            )}
            {edit("discord", "Discord", discord === "on")}
            {discord === "on" && (
              <RemoveButton
                name="Discord"
                disabled={saving}
                onClick={() =>
                  remove("Putuskan Discord?", "Peringatan tidak lagi dikirim ke Discord.", {
                    DISCORD_WEBHOOK_URL: "",
                  })
                }
              />
            )}
          </ConnectionRow>
          <ConnectionRow
            mark="telegram"
            name="Telegram"
            words={
              telegram === "no-chat"
                ? {
                    status: "warn",
                    label: "Belum selesai",
                    text: "Token bot sudah tersimpan, tetapi chat ID belum diisi.",
                  }
                : channelWords(
                    telegram === "on",
                    "Dikirim oleh bot Anda ke satu percakapan.",
                    connections?.telegram.lastTest ?? null,
                    reasons.telegram ?? null,
                  )
            }
          >
            {telegram === "on" && (
              <TestButton channel="telegram" disabled={saving} onTest={sendTest} />
            )}
            {edit("telegram", "Telegram", telegram === "on")}
            {telegram !== "off" && (
              <RemoveButton
                name="Telegram"
                disabled={saving}
                onClick={() =>
                  remove(
                    "Putuskan Telegram?",
                    telegram === "on"
                      ? "Peringatan tidak lagi dikirim ke Telegram."
                      : "Token bot yang tersimpan akan dihapus.",
                    { TELEGRAM_BOT_TOKEN: "", TELEGRAM_CHAT_ID: "" },
                  )
                }
              />
            )}
          </ConnectionRow>
          <ConnectionRow
            mark="healthchecks"
            name="Healthchecks.io"
            words={heartbeatWords(settings.heartbeat, alerts?.heartbeat ?? null)}
          >
            {edit("heartbeat", "Healthchecks.io", settings.heartbeat)}
            {settings.heartbeat && (
              <RemoveButton
                name="Healthchecks.io"
                disabled={saving}
                onClick={() =>
                  remove(
                    "Putuskan Healthchecks.io?",
                    "Anda tidak lagi diberi tahu jika seluruh server mati.",
                    { HEALTHCHECKS_PING_URL: "" },
                  )
                }
              />
            )}
          </ConnectionRow>
        </ul>
      </Card>
      {editing !== null && (
        <ValuesDialog key={editing} what={editing} save={save} onClose={() => setEditing(null)} />
      )}
    </>
  );
}

export function NotificationsPage({ onSaved }: { onSaved: () => void }) {
  // Only for the last test times; the channels stay editable if other connections cannot be read.
  const { data, reload } = useLive(getConnections, 60_000);
  return (
    <>
      <Crumb to="/connections" label="Sambungan" current="Notifikasi" />
      <PageHead title="Notifikasi" />
      <Channels connections={data} onTested={reload} onSaved={onSaved} />
    </>
  );
}

function TestButton({
  channel,
  disabled,
  onTest,
}: {
  channel: Channel;
  disabled: boolean;
  onTest: (channel: Channel) => Promise<void>;
}) {
  const [sending, setSending] = useState(false);
  return (
    <button
      type="button"
      className="btn sm"
      disabled={disabled || sending}
      onClick={async () => {
        setSending(true);
        await onTest(channel);
        setSending(false);
      }}
    >
      Kirim pesan uji<span className="sr-only"> ke {CHANNEL[channel]}</span>
    </button>
  );
}

const RemoveButton = ({
  name,
  disabled,
  onClick,
}: {
  name: string;
  disabled: boolean;
  onClick: () => void;
}) => (
  <button
    type="button"
    className="btn sm risk"
    aria-label={`Putuskan ${name}`}
    disabled={disabled}
    onClick={onClick}
  >
    Putuskan
  </button>
);

/** Discord and Telegram can be saved only after a test message with the same values was sent. */
function ValuesDialog({ what, save, onClose }: { what: Editing; save: Save; onClose: () => void }) {
  const { title, text, steps, inputs } = FORMS[what];
  const channel = what === "heartbeat" ? null : what;
  const [values, setValues] = useState<NotificationValues>({});
  const [test, setTest] = useState<"none" | "sending" | "sent">("none");
  /** A value that cannot be right, found before sending. */
  const [problem, setProblem] = useState<string | null>(null);
  /** Why the last test failed. It stays while the values are corrected, until the next test. */
  const [failure, setFailure] = useState<string | null>(null);
  /** An answer for values that have changed since no longer counts. */
  const turn = useRef(0);
  const trimmed: NotificationValues = Object.fromEntries(
    inputs.map(({ key }) => [key, (values[key] ?? "").trim()]),
  );
  const wrong = valuesProblem(what, trimmed);
  const shown = problem ?? failure;

  const send = async () => {
    if (channel === null || test === "sending") return;
    if (wrong) return setProblem(wrong.text);
    turn.current += 1;
    const mine = turn.current;
    setProblem(null);
    setFailure(null);
    setTest("sending");
    try {
      await testNotification(channel, trimmed);
      if (mine === turn.current) setTest("sent");
    } catch (error) {
      if (mine !== turn.current) return;
      setTest("none");
      setFailure(errorText(error));
    }
  };

  return (
    <FormDialog
      title={title}
      text={text}
      action="Simpan"
      code
      ready={channel === null || test === "sent"}
      check={() => {
        if (wrong) throw new FieldProblem(wrong.key, wrong.text);
      }}
      run={(input) => save(trimmed, input)}
      onClose={onClose}
    >
      {(field) => (
        <>
          {steps && (
            <ol className="numbered">
              {steps.map((step, index) => (
                // biome-ignore lint/suspicious/noArrayIndexKey: a fixed list
                <li key={index}>{step}</li>
              ))}
            </ol>
          )}
          {inputs.map(({ key, label, hint, placeholder, secret }) => (
            <Field key={key} label={label} hint={hint}>
              <input
                type={secret ? "password" : "text"}
                value={values[key] ?? ""}
                onChange={(event) => {
                  turn.current += 1;
                  setTest("none");
                  setProblem(null);
                  setValues({ ...values, [key]: event.target.value });
                }}
                placeholder={placeholder}
                autoComplete="off"
                autoCapitalize="none"
                spellCheck={false}
                {...field(key)}
              />
            </Field>
          ))}
          {channel !== null && (
            <div className="try">
              <button
                type="button"
                className="btn sm"
                aria-disabled={test === "sending"}
                onClick={send}
              >
                {test === "sending" && <Spinner />}
                Kirim pesan uji
              </button>
              <span role="status" className={shown ? "err" : "dim sm-t"}>
                {shown ??
                  (test === "sent"
                    ? `Pesan uji telah dikirim. Periksa ${CHANNEL[channel]}, lalu simpan.`
                    : "Simpan dapat dipilih setelah pesan uji terkirim.")}
              </span>
            </div>
          )}
        </>
      )}
    </FormDialog>
  );
}
