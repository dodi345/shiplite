import { Link } from "react-router";
import { followed } from "../../format";
import { githubBlocked } from "../../lib/github-problem";
import { type AppForm, manifestText } from "../../lib/manifest";
import { Card, Notice } from "../../ui/controls";
import { useOnReturn } from "../app/use-return";
import { Outside } from "../connections/Guide";
import { RepoFile } from "./ConnectStep";

/** The deploy.json in the repository is in use, and says something else than what was filled in here (`form`). */
export function OwnSettings({
  form,
  file,
  repo,
  branch,
  onDrop,
  onReturn,
}: {
  form: AppForm;
  /** Its path in the repository. */
  file: string;
  repo: string;
  branch: string;
  /** The user's own version is no longer needed. */
  onDrop: () => void;
  /** Back from GitHub, where the file may have been changed. */
  onReturn: () => void;
}) {
  useOnReturn(true, onReturn);
  const path = branch.split("/").map(encodeURIComponent).join("/");
  return (
    <Card
      title="Pengaturan di repositori berbeda dari isian Anda"
      text={
        <span role="status">
          Yang dipakai adalah {file} di branch {branch}. Untuk mengubahnya, sunting berkas itu di
          GitHub. Perubahannya berlaku setelah deployment berikutnya.
        </span>
      }
      footer={
        <>
          <button type="button" className="btn sm" onClick={onDrop}>
            Buang isian saya
          </button>
          <Outside className="btn sm" href={`https://github.com/${repo}/edit/${path}/${file}`}>
            Sunting {file} di GitHub
          </Outside>
        </>
      }
    >
      <RepoFile
        name={`${file} Anda`}
        place="Isian ini hanya tersimpan di peramban ini. Salin jika masih diperlukan."
        text={manifestText(form)}
      />
    </Card>
  );
}

/** The repository could not be read, so it is not known whether what was filled in here is in it. */
export function NotCompared({
  error,
  loading,
  onRetry,
}: {
  error: string;
  loading: boolean;
  onRetry: () => void;
}) {
  useOnReturn(true, onRetry);
  return (
    <div className="new-gap">
      <Notice
        status="warn"
        title="Isian Anda belum dapat dibandingkan"
        action={
          <>
            {githubBlocked(error) && (
              <Link className="btn sm" to="/connections/github">
                Buka Sambungan › GitHub
              </Link>
            )}
            <button type="button" className="btn sm" disabled={loading} onClick={onRetry}>
              Coba lagi
            </button>
          </>
        }
      >
        Repositori tidak dapat dibaca:{" "}
        {followed(error, "Isian Anda tetap tersimpan di peramban ini.")}
      </Notice>
    </div>
  );
}
