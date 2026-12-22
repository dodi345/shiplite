import { type ReactNode, useEffect, useRef, useState } from "react";
import {
  ApiError,
  getNotifications,
  type Notifications,
  type NotificationValues,
  saveNotifications,
} from "../api";
import { ago, sentence } from "../format";
import { followSave, type SaveResult, saveNotice } from "../lib/notify-save";
import { waitForPanel } from "../lib/restart";
import { useToast } from "../toast";
import { Notice, Spinner } from "./controls";
import { type RunInput, unlessClosed } from "./dialog";

// Saves notification settings, for Sambungan (channels) and Pengaturan (daily summary). The panel restarts itself every
// time, so the result is known only after it is back.

/** previousAt = time of the previous save, to recognise a new record. */
type Result = SaveResult & { previousAt: string | null };
export type Save = (values: NotificationValues, input: RunInput) => Promise<void>;

/** `onEnd`: the panel is back, or is no longer waited for. */
export function useNotificationSave(onEnd: () => void) {
  const [saving, setSaving] = useState(false);
  const [result, setResult] = useState<Result | null>(null);
  const toast = useToast();
  const alive = useRef(false);
  useEffect(() => {
    alive.current = true;
    return () => {
      alive.current = false;
    };
  }, []);

  /** Send, then wait for the panel to return. A refusal from the panel is thrown, so that the dialog shows it. */
  const save: Save = async (values, { code, signal }) => {
    // The last record is read right before saving: another user may have saved first.
    const before = await unlessClosed(signal, getNotifications());
    try {
      await saveNotifications(values, code);
    } catch (problem) {
      // The panel stopped to restart before the answer arrived.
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
      onEnd();
    });
  };
  return { saving, result, save };
}

/** Progress and result of a save; a failure that became known only later is read from `last`. */
export function SaveState({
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
  // On a phone the button is far below: progress and result must stay visible.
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
