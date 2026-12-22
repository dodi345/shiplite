import { type ReactNode, useEffect, useRef, useState } from "react";
import {
  type AlertsInfo,
  ApiError,
  api,
  errorText,
  getNotifications,
  type NotificationKey,
  type Notifications,
  type NotificationValues,
  saveNotifications,
  testNotification,
} from "../../api";
import { ago, sentence } from "../../format";
import { followSave, type SaveResult, saveNotice } from "../../lib/notify-save";
import { waitForPanel } from "../../lib/restart";
import { summaryChanges, summaryText, zoneOptions } from "../../lib/summary";
import { useToast, withToast } from "../../toast";
import { Card, Field, Notice, Pill, Spinner } from "../../ui/controls";
import { type RunInput, unlessClosed, useConfirm } from "../../ui/dialog";
import { FieldProblem, FormDialog } from "../../ui/form-dialog";
import { useLive } from "../app/use-live";
import { RetryNotice } from "../Backups";

type Channel = "discord" | "telegram";
const CHANNEL: Record<Channel, string> = { discord: "Discord", telegram: "Telegram" };
type Editing = Channel | "heartbeat" | "summary";
type Saved = {
  settings: Notifications;
  /** null = keadaan pengirimannya tidak terbaca; pengaturannya tetap dapat diubah. */
  alerts: AlertsInfo | null;
  problem: string | null;
};
/** previousAt = waktu simpan sebelumnya, untuk mengenali catatan yang baru. */
type Result = SaveResult & { previousAt: string | null };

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

/** onSaved: pemberitahuan di kerangka bergantung pada saluran yang terpasang. */
export function NotificationsTab({ onSaved }: { onSaved: () => void }) {
  const { data, error, reload } = useLive(load, 60_000);
  const [editing, setEditing] = useState<Editing | null>(null);
  const [saving, setSaving] = useState(false);
  const [result, setResult] = useState<Result | null>(null);
  const toast = useToast();
  const confirm = useConfirm();
  const alive = useRef(false);
  useEffect(() => {
    alive.current = true;
    return () => {
      alive.current = false;
    };
  }, []);

  // Selama panel dimulai ulang, koneksi yang putus sudah dijelaskan oleh SaveState.
  const stale = error !== null && !saving && (
    <div className="tab-notice">
      <RetryNotice title="Pengaturan tidak dapat dimuat" reason={error} onRetry={reload} />
    </div>
  );
  if (!data) return stale || <p className="page-state">Memuat…</p>;
  const { settings, alerts, problem: unread } = data;

  /** Kirim, lalu tunggu panel kembali. Penolakan dari panel dilempar, supaya tampil di dialognya. */
  const save = async (values: NotificationValues, { code, signal }: RunInput) => {
    // Catatan terakhir dibaca tepat sebelum menyimpan: pengguna lain dapat menyimpan lebih dulu.
    const before = await unlessClosed(signal, getNotifications());
    try {
      await saveNotifications(values, code);
    } catch (problem) {
      // Panel berhenti untuk memulai ulang sebelum jawabannya tiba.
      if (!(problem instanceof ApiError && problem.dropped)) throw problem;
    }
    setResult(null);
    setSaving(true);
    const previousAt = before.lastSave?.at ?? null;
    void followSave(previousAt, {
      read: getNotifications,
      wait: () => waitForPanel(before.startedAt),
    }).then((outcome) => {
      if (!alive.current) return;
      setSaving(false);
      setResult({ ...outcome, previousAt });
      if (outcome.state === "saved") toast.show({ tone: "ok", title: "Pengaturan tersimpan" });
      reload();
      onSaved();
    });
  };

  const remove = (title: string, text: string, values: NotificationValues) =>
    confirm({
      title,
      text: `${text} Panel dimulai ulang untuk menerapkannya.`,
      action: "Putuskan",
      danger: true,
      code: true,
      run: (input) => save(values, input),
    });
  const sendTest = (channel: Channel) =>
    withToast(
      toast,
      {
        loading: `Mengirim pesan uji ke ${CHANNEL[channel]}…`,
        success: `Pesan uji telah dikirim ke ${CHANNEL[channel]}`,
        failure: `Pesan uji ke ${CHANNEL[channel]} gagal dikirim`,
      },
      () => api("POST", "/api/alerts/test", { channel }),
    ).then(reload);

  const edit = (what: Editing, label: string, name: string) => (
    <button
      type="button"
      className="btn sm"
      aria-label={`${label} ${name}`}
      disabled={saving}
      onClick={() => setEditing(what)}
    >
      {label}
    </button>
  );
  const heartbeat = alerts?.heartbeat ?? null;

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
            {settings.discord === "on" || settings.telegram === "on"
              ? "Nilai yang tersimpan tidak pernah ditampilkan lagi."
              : "Peringatan saat ini hanya tampil di panel. Hubungkan satu saluran agar Anda segera mengetahuinya."}
            {alerts !== null &&
              alerts.unsent > 0 &&
              ` ${alerts.unsent} pesan menunggu dikirim ulang.`}
          </span>
        }
      >
        <ul className="list">
          <Row
            name="Discord"
            on={settings.discord === "on"}
            text="Dikirim ke satu kanal di server Discord Anda."
          >
            {settings.discord === "on" ? (
              <>
                <TestButton channel="discord" disabled={saving} onTest={sendTest} />
                {edit("discord", "Ubah", "Discord")}
                <RemoveButton
                  name="Discord"
                  disabled={saving}
                  onClick={() =>
                    remove("Putuskan Discord?", "Peringatan tidak lagi dikirim ke Discord.", {
                      DISCORD_WEBHOOK_URL: "",
                    })
                  }
                />
              </>
            ) : (
              edit("discord", "Hubungkan", "Discord")
            )}
          </Row>
          <Row
            name="Telegram"
            on={settings.telegram === "on"}
            text={
              settings.telegram === "no-chat"
                ? "Token bot sudah tersimpan, tetapi chat ID belum diisi."
                : "Dikirim oleh bot Anda ke satu percakapan."
            }
          >
            {settings.telegram === "on" && (
              <TestButton channel="telegram" disabled={saving} onTest={sendTest} />
            )}
            {edit("telegram", settings.telegram === "on" ? "Ubah" : "Hubungkan", "Telegram")}
            {settings.telegram !== "off" && (
              <RemoveButton
                name="Telegram"
                disabled={saving}
                onClick={() =>
                  remove(
                    "Putuskan Telegram?",
                    settings.telegram === "on"
                      ? "Peringatan tidak lagi dikirim ke Telegram."
                      : "Token bot yang tersimpan akan dihapus.",
                    { TELEGRAM_BOT_TOKEN: "", TELEGRAM_CHAT_ID: "" },
                  )
                }
              />
            )}
          </Row>
          <Row name="Ringkasan harian" text={summaryText(settings)}>
            {edit("summary", "Atur waktu", "ringkasan harian")}
          </Row>
        </ul>
      </Card>
      <Card
        title="Pemantauan dari luar"
        text="Jika seluruh server mati, panel ini juga tidak dapat mengirim peringatan. Healthchecks.io memberi tahu Anda saat server berhenti melapor."
      >
        <ul className="list">
          <Row
            name="Healthchecks.io"
            on={settings.heartbeat}
            problem={settings.heartbeat && heartbeat !== null && heartbeat.error !== null}
            text={
              !settings.heartbeat
                ? "Gratis untuk satu server."
                : heartbeat === null
                  ? "Melapor setiap 5 menit."
                  : heartbeat.error !== null
                    ? `Laporan terakhir gagal dikirim: ${sentence(heartbeat.error)}`
                    : heartbeat.okAt === null
                      ? "Laporan pertama dikirim dalam 5 menit."
                      : `Melapor setiap 5 menit. Terakhir ${ago(heartbeat.okAt)}.`
            }
          >
            {edit("heartbeat", settings.heartbeat ? "Ubah" : "Hubungkan", "Healthchecks.io")}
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
          </Row>
        </ul>
      </Card>
      {editing === "summary" && (
        <SummaryDialog stored={settings} save={save} onClose={() => setEditing(null)} />
      )}
      {editing !== null && editing !== "summary" && (
        <ValuesDialog key={editing} what={editing} save={save} onClose={() => setEditing(null)} />
      )}
    </>
  );
}

function Row({
  name,
  text,
  on,
  problem,
  children,
}: {
  name: string;
  text: string;
  /** undefined = bukan sesuatu yang terhubung atau tidak. */
  on?: boolean;
  problem?: boolean;
  children: ReactNode;
}) {
  return (
    <li>
      <div>
        <strong>{name}</strong>
        <p className="dim">{text}</p>
      </div>
      {problem ? (
        <Pill status="bad">Bermasalah</Pill>
      ) : (
        on !== undefined && (
          <Pill status={on ? "ok" : "off"}>{on ? "Terhubung" : "Belum terhubung"}</Pill>
        )
      )}
      <div className="acts">{children}</div>
    </li>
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

/** Kemajuan dan hasil penyimpanan; kegagalan yang baru diketahui kemudian dibaca dari `last`. */
function SaveState({
  saving,
  result,
  last,
}: {
  saving: boolean;
  result: Result | null;
  last: Notifications["lastSave"];
}) {
  const notice = saveNotice(result, last, Date.now());
  let shown: ReactNode = null;
  if (saving || notice?.state === "pending")
    shown = (
      <div className="alert" role="status">
        <Spinner />
        <p>
          <strong>Menyimpan dan memulai ulang panel…</strong>
          Panel terputus selama beberapa detik. Halaman ini menunggu sampai panel kembali.
        </p>
      </div>
    );
  else if (notice?.state === "failed")
    shown = (
      <Notice
        status="bad"
        title={`Pengaturan tidak tersimpan${notice.at === null ? "" : `, ${ago(notice.at)}`}`}
      >
        {sentence(notice.error)}
      </Notice>
    );
  else if (notice?.state === "unsent")
    shown = (
      <Notice status="bad" title="Pengaturan belum tersimpan">
        Permintaannya tidak sampai ke panel. Periksa koneksi Anda, lalu simpan lagi.
      </Notice>
    );
  else if (notice?.state === "unknown")
    shown = (
      <Notice status="warn" title="Panel belum menjawab setelah 90 detik">
        Tunggu sebentar, lalu muat ulang halaman ini untuk melihat hasilnya.
      </Notice>
    );
  // Di HP tombolnya jauh di bawah: kemajuan dan hasilnya harus tetap terlihat.
  const box = useRef<HTMLDivElement>(null);
  const state = saving ? "saving" : result?.state;
  useEffect(() => {
    if (state !== undefined) box.current?.scrollIntoView({ block: "nearest" });
  }, [state]);
  return (
    shown && (
      <div className="tab-notice" ref={box}>
        {shown}
      </div>
    )
  );
}

type Input = {
  key: NotificationKey;
  label: string;
  hint?: string;
  placeholder?: string;
  /** Aturan yang sama dengan config.ts di server. */
  rule: RegExp;
  problem: string;
  secret?: boolean;
};
const FORMS: Record<
  Exclude<Editing, "summary">,
  { title: string; text: ReactNode; inputs: Input[] }
> = {
  discord: {
    title: "Hubungkan Discord",
    text: "Di Discord, buka Edit Channel › Integrations › Webhooks, buat webhook baru, lalu salin URL-nya.",
    inputs: [
      {
        key: "DISCORD_WEBHOOK_URL",
        label: "URL webhook",
        placeholder: "https://discord.com/api/webhooks/…",
        rule: /^https:\/\/(?:ptb\.|canary\.)?discord(?:app)?\.com\/api\/webhooks\/\d+\/[\w-]+$/,
        problem: "Isi URL webhook dari Discord, diawali https://discord.com/api/webhooks/.",
        secret: true,
      },
    ],
  },
  telegram: {
    title: "Hubungkan Telegram",
    text: "Buat bot melalui @BotFather, lalu kirim /start ke bot tersebut agar bot dapat mengirim pesan kepada Anda.",
    inputs: [
      {
        key: "TELEGRAM_BOT_TOKEN",
        label: "Token bot",
        hint: "Diberikan oleh @BotFather.",
        rule: /^\d{5,}:[A-Za-z0-9_-]{30,}$/,
        problem: "Token bot terdiri dari angka, titik dua, lalu huruf dan angka.",
        secret: true,
      },
      {
        key: "TELEGRAM_CHAT_ID",
        label: "Chat ID",
        hint: "Angka ID akun Telegram Anda. Kirim pesan ke @userinfobot untuk melihatnya.",
        rule: /^-?\d{1,20}$/,
        problem: "Chat ID hanya terdiri dari angka.",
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
        rule: /^https:\/\/[^\s/]+\/\S+$/,
        problem: "Isi alamat lengkap yang diawali https://.",
        secret: true,
      },
    ],
  },
};

type Save = (values: NotificationValues, input: RunInput) => Promise<void>;

/** Discord dan Telegram baru dapat disimpan setelah pesan uji dengan isian yang sama terkirim. */
function ValuesDialog({
  what,
  save,
  onClose,
}: {
  what: Exclude<Editing, "summary">;
  save: Save;
  onClose: () => void;
}) {
  const { title, text, inputs } = FORMS[what];
  const channel = what === "heartbeat" ? null : what;
  const [values, setValues] = useState<NotificationValues>({});
  const [test, setTest] = useState<"none" | "sending" | "sent">("none");
  const [problem, setProblem] = useState<string | null>(null);
  /** Jawaban untuk isian yang sudah diubah tidak berlaku lagi. */
  const turn = useRef(0);
  const trimmed: NotificationValues = Object.fromEntries(
    inputs.map(({ key }) => [key, (values[key] ?? "").trim()]),
  );
  const wrong = inputs.find(({ key, rule }) => !rule.test(trimmed[key] ?? ""));

  const send = async () => {
    if (channel === null || test === "sending") return;
    if (wrong) return setProblem(wrong.problem);
    turn.current += 1;
    const mine = turn.current;
    setProblem(null);
    setTest("sending");
    try {
      await testNotification(channel, trimmed);
      if (mine === turn.current) setTest("sent");
    } catch (error) {
      if (mine !== turn.current) return;
      setTest("none");
      setProblem(errorText(error));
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
        if (wrong) throw new FieldProblem(wrong.key, wrong.problem);
      }}
      run={(input) => save(trimmed, input)}
      onClose={onClose}
    >
      {(field) => (
        <>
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
              <span role="status" className={problem ? "err" : "dim sm-t"}>
                {problem ??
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
