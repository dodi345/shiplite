import { useState } from "react";
import { connectDatabase, type DatabaseView } from "../../api";
import { Field } from "../../ui/controls";
import { FieldProblem, FormDialog } from "../../ui/form-dialog";
import { BackupChoice } from "./BackupNote";
import {
  connectionBody,
  connectionProblem,
  readConnection,
  TestedConnection,
  useTestedConnection,
} from "./parts";

/** A database that somebody else made, on this server or elsewhere. Its password is only in the state of this dialog. */
export function ConnectDialog({
  onChanged,
  onConnected,
  onClose,
}: {
  /** The list changed while no other page is opened: read it again. */
  onChanged: () => void;
  onConnected: (database: DatabaseView) => void;
  onClose: () => void;
}) {
  const form = useTestedConnection("postgres");
  /** null = not typed: the name of the database itself. */
  const [typed, setTyped] = useState<string | null>(null);
  /** null = not chosen: on for this server, off for another. */
  const [daily, setDaily] = useState<boolean | null>(null);
  const [anyway, setAnyway] = useState(false);
  const { draft, testing, passed, failed } = form;
  const read = readConnection(draft);
  const own = read?.connection.database ?? "";
  const name = typed ?? own.slice(0, 48);
  const backup = daily ?? read?.local ?? false;

  return (
    <FormDialog
      title="Hubungkan database yang sudah ada"
      text="Database di server ini atau di layanan lain. Isinya tidak diubah."
      action="Hubungkan"
      busyText="Menghubungkan database…"
      ready={!testing && (passed || anyway)}
      check={() => {
        const found = connectionProblem(draft);
        if (found !== null) throw new FieldProblem("connection", found);
        const length = [...name.trim()].length;
        if (length === 0 || length > 48)
          throw new FieldProblem("name", "Isi nama, paling panjang 48 karakter.");
      }}
      run={async ({ signal }) => {
        const connection = connectionBody(draft);
        const made = await connectDatabase({ name: name.trim(), connection, backup });
        // Closed meanwhile: whoever closed it stays where they are, and finds it in the list.
        if (signal.aborted) onChanged();
        else onConnected(made.database);
      }}
      onClose={onClose}
    >
      {(field) => (
        <>
          <TestedConnection
            form={{
              ...form,
              change: (next) => {
                form.change(next);
                setAnyway(false);
              },
            }}
            disabled={field("connection").readOnly}
            hint="Diperlukan sebelum menghubungkan."
          >
            <Field label="Nama di Shiplite">
              <input
                value={name}
                onChange={(event) => setTyped(event.target.value)}
                autoComplete="off"
                autoCapitalize="none"
                spellCheck={false}
                {...field("name")}
              />
            </Field>
            <BackupChoice value={backup} disabled={field("backup").readOnly} onChange={setDaily} />
          </TestedConnection>
          {failed && (
            <label className="c">
              <input
                type="checkbox"
                checked={anyway}
                onChange={(event) => setAnyway(event.target.checked)}
              />
              <span>Hubungkan walaupun tesnya belum berhasil</span>
            </label>
          )}
        </>
      )}
    </FormDialog>
  );
}
