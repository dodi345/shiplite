import { commitUrl } from "../../format";

/** Kode versi pendek, dengan tautan ke commit jika repositorinya diketahui. */
export function CommitCode({
  version,
}: {
  version: { sha: string; repository?: string | undefined };
}) {
  const url = commitUrl(version);
  const code = <code>{version.sha.slice(0, 7)}</code>;
  if (!url) return code;
  return (
    <a className="app-commit" href={url} target="_blank" rel="noreferrer">
      {code}
      <span className="sr-only"> (lihat commit di GitHub, tab baru)</span>
    </a>
  );
}
