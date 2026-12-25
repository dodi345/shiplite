import { useState } from "react";
import { type JobView, removeSpace, type SpaceView } from "../../api";
import {
  AFTER_REMOVAL,
  LAST_BACKUP_COMPLETE,
  lastBackupText,
  REMOVAL_KEEPS,
  removalEffects,
} from "../../lib/space-words";
import { Field } from "../../ui/controls";
import { FieldProblem, FormDialog } from "../../ui/form-dialog";
import { useJob } from "../../ui/jobs";

/** Deletes a space with everything in it. Going without a last backup is a choice of its own. */
export function RemoveSpaceDialog({
  space,
  onRemoving,
  onEnded,
  onClose,
}: {
  space: SpaceView;
  /** Before the request, because the space can be gone before its answer comes, and `false` when it failed. */
  onRemoving: (removing: boolean) => void;
  /** The process ended, with any result; `true` = the result has been said. */
  onEnded: (job: JobView) => unknown;
  onClose: () => void;
}) {
  const { id, name } = space;
  const [typed, setTyped] = useState("");
  const [withoutBackup, setWithoutBackup] = useState(false);
  const { begin } = useJob();
  const backups = lastBackupText(space);
  return (
    <FormDialog
      title={`Hapus ruang ${name}?`}
      text="Yang berikut dihapus permanen:"
      action={withoutBackup ? "Hapus tanpa cadangan" : "Hapus ruang"}
      danger
      code
      check={() => {
        if (typed.trim() !== name)
          throw new FieldProblem("confirm", `Teks harus sama persis: ${name}`);
      }}
      run={async ({ code }) => {
        onRemoving(true);
        try {
          await begin(removeSpace(id, { confirm: name, withoutBackup, code }), onEnded);
        } catch (error) {
          onRemoving(false);
          throw error;
        }
      }}
      onClose={onClose}
    >
      {(field) => (
        <>
          <ul className="space-effects">
            {removalEffects(space).map((text) => (
              <li key={text}>{text}</li>
            ))}
          </ul>
          <p className="space-note">{REMOVAL_KEEPS}</p>
          <p className="space-note">{AFTER_REMOVAL}</p>
          <p className="space-note">
            {withoutBackup
              ? "Tidak ada cadangan terakhir. Data yang belum tercadangkan tidak dapat dipulihkan oleh siapa pun."
              : "Sebelum menghapus, server membuat cadangan terakhir di penyimpanan ruang ini. Hanya kunci cadangan milik anggotanya yang dapat membukanya. Jika pencadangan gagal, tidak ada yang dihapus, tetapi ruang ini tetap dibekukan. Ruang yang berisi data tetapi tidak memiliki penyimpanan cadangan tidak dapat dihapus dengan cara ini."}
          </p>
          {!withoutBackup && <p className="space-note">{LAST_BACKUP_COMPLETE}</p>}
          {backups !== null && <p className="space-note">{backups}</p>}
          <label className="c app-secrets">
            <input
              type="checkbox"
              checked={withoutBackup}
              onChange={(event) => setWithoutBackup(event.target.checked)}
            />
            <span>
              Hapus tanpa cadangan terakhir
              <small>
                Untuk ruang tanpa penyimpanan cadangan. Tanpa penyimpanan, tidak ada data yang dapat
                dipulihkan.
              </small>
            </span>
          </label>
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
