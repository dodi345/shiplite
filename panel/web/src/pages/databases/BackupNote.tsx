import { Link } from "react-router";
import { Notice } from "../../ui/controls";
import { useBackupStatus } from "../Backups";

// Whether the databases of this space are backed up at all: without a storage none of them is.

/** null = not known (yet). */
export const useStored = (): boolean | null => useBackupStatus().status?.configured ?? null;

/** On a page about databases of a space without a storage. */
export const NoStorageNotice = ({ title }: { title: string }) => (
  <Notice
    status="warn"
    title={title}
    action={
      <Link className="btn sm" to="/connections/storage">
        Atur penyimpanan
      </Link>
    }
  >
    Ruang ini belum memiliki penyimpanan cadangan.
  </Notice>
);

/** In a form for a new database. The link opens beside it, so that nothing typed is lost. */
export function BackupNote() {
  const stored = useStored();
  if (stored === null) return null;
  return stored ? (
    <p className="db-note">Isinya dicadangkan otomatis setiap hari.</p>
  ) : (
    <p className="db-note">
      Isinya belum dicadangkan, karena ruang ini belum memiliki penyimpanan cadangan.{" "}
      <a href="/connections/storage" target="_blank" rel="noreferrer">
        Atur penyimpanan
      </a>
    </p>
  );
}

/** For a database that Shiplite did not make: a choice, on by default when its server is this one. */
export function BackupChoice({
  value,
  disabled,
  onChange,
}: {
  value: boolean;
  disabled: boolean;
  onChange: (backup: boolean) => void;
}) {
  const stored = useStored();
  return (
    <>
      <label className="c">
        <input
          type="checkbox"
          checked={value}
          disabled={disabled}
          onChange={(event) => onChange(event.target.checked)}
        />
        <span>Cadangkan isinya setiap hari</span>
      </label>
      {value && stored === false && <BackupNote />}
    </>
  );
}
