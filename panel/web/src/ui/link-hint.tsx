import type { ReactNode } from "react";
import { linkCommand } from "../lib/inspection";
import { useSession } from "../session";
import { CopyButton } from "./copy";

/** The one way to connect an app that is on the server already with its repository: in the terminal, as root. */
export function LinkHint({
  app,
  repo,
  children,
}: {
  app: string;
  /** "owner/repo", if known. */
  repo?: string | undefined;
  children?: ReactNode;
}) {
  const command = linkCommand(app, repo);
  // Only a manager can use the terminal of the server.
  const { role } = useSession().session;
  return (
    <div className="link-hint">
      <p>
        {children ??
          `Agar secret dan kunci di GitHub diperbarui otomatis, hubungkan aplikasi ini dengan repositorinya. ${role === "manager" ? "Jalankan di server:" : "Minta pengelola server menjalankan:"}`}
      </p>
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
