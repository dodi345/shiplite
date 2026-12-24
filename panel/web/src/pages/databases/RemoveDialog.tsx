import { useState } from "react";
import { type DatabaseView, type JobView, removeDatabase } from "../../api";
import { dateTime } from "../../format";
import { joinWords } from "../../lib/runtime-rules";
import { Field } from "../../ui/controls";
import { FieldProblem, FormDialog } from "../../ui/form-dialog";
import { useJob } from "../../ui/jobs";
import { useStored } from "./BackupNote";

/** Removing makes a last backup, unless the user chooses to go without one; without a storage that is the only way. */
export function RemoveDialog({
  database: { id, name, previous, unlinkedUsers = [], lastBackup, removalProblem },
  onEnded,
  onClose,
}: {
  database: DatabaseView;
  onEnded: (job: JobView) => void;
  onClose: () => void;
}) {
  const { begin } = useJob();
  const stored = useStored();
  const [without, setWithout] = useState(false);
  // After a removal that did not finish the engine makes no other backup: the one before it counts, if it worked.
  const isRetry = removalProblem !== undefined;
  const isKept = isRetry && lastBackup?.ok === true;
  const only = isKept
    ? null
    : isRetry
      ? "Database ini tidak dapat dicadangkan lagi. Isi yang belum dicadangkan tidak dapat dikembalikan."
      : stored === false
        ? "Ruang ini belum memiliki penyimpanan cadangan, jadi isinya tidak dapat dikembalikan."
        : null;
  const [typed, setTyped] = useState("");
  const choices = [
    {
      value: false,
      title: "Buat cadangan terakhir, lalu hapus",
      text: "Isinya dapat dipulihkan sebagai database baru dari halaman Cadangan. Jika pencadangan gagal, tidak ada yang dihapus.",
    },
    {
      value: true,
      title: "Hapus tanpa cadangan terakhir",
      text: "Isi yang belum dicadangkan tidak dapat dikembalikan.",
    },
  ];
  return (
    <FormDialog
      title={`Hapus database ${name}?`}
      text={`Database beserta seluruh isinya dihapus dari server.${previous.length > 0 ? " Database sebelumnya ikut dihapus." : ""}`}
      action="Hapus database"
      danger
      code
      ready={only === null || without}
      check={() => {
        if (typed.trim() !== name)
          throw new FieldProblem("confirm", `Teks harus sama persis: ${name}`);
      }}
      run={async ({ code }) => {
        await begin(removeDatabase(id, name, code, without), onEnded);
      }}
      onClose={onClose}
    >
      {(field) => (
        <>
          {unlinkedUsers.length > 0 && (
            <p className="db-note">
              {joinWords(unlinkedUsers)} masih memakai database ini walaupun tidak terhubung di
              Shiplite, dan akan berhenti berfungsi setelah database dihapus.
            </p>
          )}
          {isKept ? (
            <p className="db-note">
              Cadangan terakhirnya dibuat {dateTime(lastBackup.at)} dan dapat dipulihkan sebagai
              database baru dari halaman Cadangan. Perubahan setelah itu tidak ada di dalamnya.
            </p>
          ) : only !== null ? (
            <label className="c app-secrets">
              <input
                type="checkbox"
                checked={without}
                onChange={(event) => setWithout(event.target.checked)}
              />
              <span>
                Hapus tanpa cadangan terakhir
                <small>{only}</small>
              </span>
            </label>
          ) : (
            <fieldset className="app-choice">
              <legend className="sr-only">Cadangan terakhir</legend>
              {choices.map(({ value, title, text }) => (
                <label key={title} className="c">
                  <input
                    type="radio"
                    name="without"
                    checked={without === value}
                    onChange={() => setWithout(value)}
                  />
                  <span>
                    {title}
                    <small>{text}</small>
                  </span>
                </label>
              ))}
            </fieldset>
          )}
          <Field
            label={
              <span>
                Ketik <strong>{name}</strong> untuk melanjutkan
              </span>
            }
          >
            <input
              value={typed}
              onChange={(event) => setTyped(event.target.value)}
              autoComplete="off"
              autoCapitalize="none"
              spellCheck={false}
              {...field("confirm")}
            />
          </Field>
        </>
      )}
    </FormDialog>
  );
}
