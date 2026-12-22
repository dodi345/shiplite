import type { ReactNode } from "react";
import { linkCommand } from "../lib/inspection";
import { CopyButton } from "./copy";

/** The one way to connect an app that is on the server already with its repository: in the terminal, as root. */
export function LinkHint({
  app,
  repo,
  children = "Agar secret dan kunci di GitHub diperbarui otomatis, hubungkan aplikasi ini dengan repositorinya. Jalankan di server:",
}: {
  app: string;
  /** "owner/repo", if known. */
  repo?: string | undefined;
  children?: ReactNode;
}) {
  const command = linkCommand(app, repo);
  return (
    <div className="link-hint">
      <p>{children}</p>
      <div className="command">
        <code>{command}</code>
        <CopyButton what="Perintah" value={command} />
      </div>
      {command.endsWith(" pemilik/repo") && (
        <p className="dim">
          Ganti <code>pemilik/repo</code> dengan nama repositorinya di GitHub.
        </p>
      )}
    </div>
  );
}
