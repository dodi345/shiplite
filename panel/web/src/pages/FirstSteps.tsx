import { type ReactNode, useState } from "react";
import { Link } from "react-router";
import { type Connections, errorText, getConnections, saveFirstSteps } from "../api";
import { firstSteps, type StepView } from "../lib/first-steps";
import { useSession } from "../session";
import { useToast } from "../toast";
import { Card, Pill, Tick } from "../ui/controls";
import { useLive } from "./app/use-live";

const MARKS = {
  todo: "off",
  skipped: "off",
  attention: "warn",
  done: "ok",
} as const;
const LABELS = { done: "Selesai", attention: "Perlu diperiksa", skipped: "Dilewati" };

/**
 * First steps while there is no app. `children` is shown once the list is closed, or when its state cannot be read:
 * adding an app does not depend on it.
 */
export function FirstSteps({ children }: { children: ReactNode }) {
  const { data, error } = useLive(getConnections, 60_000);
  /** The choice just stored on this page; it wins over the answer loaded before it. */
  const [saved, setSaved] = useState<Connections["steps"] | null>(null);
  const [saving, setSaving] = useState(false);
  const toast = useToast();
  const { session, space } = useSession();
  if (!data) return error === null ? <p className="page-state">Memuat…</p> : children;
  const steps = saved ?? data.steps;
  if (steps.closed) return children;

  const save = async (change: Partial<Connections["steps"]>) => {
    setSaving(true);
    try {
      setSaved(await saveFirstSteps(change));
    } catch (problem) {
      toast.show({
        tone: "bad",
        title: "Pilihan Anda belum tersimpan",
        description: errorText(problem),
      });
    }
    setSaving(false);
  };

  return (
    <Card
      title="Langkah awal"
      text={
        session.shared && space
          ? `Siapkan ruang ${space.name}. Akun yang dihubungkan hanya digunakan oleh ruang ini. Semua langkah dapat dilewati.`
          : "Siapkan server Anda. Setiap langkah dapat dilewati dan diatur lagi di Sambungan."
      }
      actions={
        <button
          type="button"
          className="btn sm"
          disabled={saving}
          onClick={() => save({ closed: true })}
        >
          Tutup daftar
        </button>
      }
    >
      <ol className="list first-steps">
        {firstSteps({ ...data, steps }).map((step) => (
          <Step
            key={step.id}
            step={step}
            saving={saving}
            onSkip={(id) => save({ skipped: [...steps.skipped, id] })}
          />
        ))}
      </ol>
    </Card>
  );
}

function Step({
  step: { id, title, text, to, state },
  saving,
  onSkip,
}: {
  step: StepView;
  saving: boolean;
  onSkip: (id: Exclude<StepView["id"], "app">) => void;
}) {
  return (
    <li>
      <Tick status={MARKS[state]} />
      <div>
        <div className="connection-name">
          <strong>{title}</strong>
          {state !== "todo" && <Pill status={MARKS[state]}>{LABELS[state]}</Pill>}
        </div>
        <p className="dim">{text}</p>
      </div>
      <div className="acts">
        {id !== "app" && state === "todo" && (
          <button
            type="button"
            className="btn sm"
            aria-label={`Lewati: ${title}`}
            disabled={saving}
            onClick={() => onSkip(id)}
          >
            Lewati
          </button>
        )}
        <Link
          className={id === "app" ? "btn sm go" : "btn sm"}
          to={to}
          aria-label={id === "app" ? undefined : `Buka: ${title}`}
        >
          {id === "app" ? "Tambah aplikasi" : state === "attention" ? "Periksa" : "Buka"}
        </Link>
      </div>
    </li>
  );
}
