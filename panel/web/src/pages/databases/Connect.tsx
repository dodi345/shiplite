import { useState } from "react";
import { connectDatabase, type DatabaseView } from "../../api";
import { Field, Spinner } from "../../ui/controls";
import { FieldProblem, FormDialog } from "../../ui/form-dialog";
import {
  ConnectionFields,
  connectionBody,
  connectionProblem,
  emptyConnection,
  NOT_BACKED_UP,
  readConnection,
  TestResultView,
  useDatabaseTest,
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
  const [draft, setDraft] = useState(() => emptyConnection("postgres"));
  /** null = not typed: the name of the database itself. */
  const [typed, setTyped] = useState<string | null>(null);
  const [problem, setProblem] = useState<string | null>(null);
  const [passed, setPassed] = useState(false);
  const [anyway, setAnyway] = useState(false);
  const { result, testing, installing, error, run, reset } = useDatabaseTest();
  const read = readConnection(draft);
  const own = read?.connection.database ?? "";
  const name = typed ?? own.slice(0, 48);
  const failed = error !== null || (result !== null && !passed);

  const test = async () => {
    const found = connectionProblem(draft);
    setProblem(found);
    if (found === null) setPassed(await run({ connection: connectionBody(draft) }));
  };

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
        // Not asked and not shown until databases have backups: those on this server will be in them.
        const body = { name: name.trim(), connection, backup: read?.local ?? false };
        const made = await connectDatabase(body);
        // Closed meanwhile: whoever closed it stays where they are, and finds it in the list.
        if (signal.aborted) onChanged();
        else onConnected(made.database);
      }}
      onClose={onClose}
    >
      {(field) => (
        <>
          <ConnectionFields
            value={draft}
            disabled={testing || field("connection").readOnly}
            onChange={(next) => {
              setDraft(next);
              // The answer was about another address.
              setProblem(null);
              setPassed(false);
              setAnyway(false);
              reset();
            }}
          />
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
          <div className="acts db-try">
            <button
              type="button"
              className="btn"
              aria-disabled={testing}
              onClick={() => testing || void test()}
            >
              {testing && <Spinner />}
              Tes koneksi
            </button>
            <span className="dim" role="status">
              {installing
                ? "Memasang alat database di server…"
                : testing
                  ? "Menguji koneksi…"
                  : !passed && !failed && "Diperlukan sebelum menghubungkan."}
            </span>
          </div>
          {(problem ?? error) && (
            <p className="err" role="alert">
              {problem ?? error}
            </p>
          )}
          {result && <TestResultView result={result} />}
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
          <p className="db-note">{NOT_BACKED_UP}</p>
        </>
      )}
    </FormDialog>
  );
}
