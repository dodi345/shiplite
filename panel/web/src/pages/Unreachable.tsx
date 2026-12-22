import { useState } from "react";
import { Spinner } from "../ui/controls";

/** Panel tidak menjawab saat halaman dibuka. `reason` = kalimat dari ApiError. */
export function UnreachablePage({
  reason,
  onRetry,
}: {
  reason: string;
  onRetry: () => Promise<void>;
}) {
  const [busy, setBusy] = useState(false);
  const retry = async () => {
    setBusy(true);
    await onRetry();
    setBusy(false);
  };
  return (
    <main className="gate">
      <section className="card pad">
        <img src="/icon.svg" alt="" />
        <h1>Panel tidak dapat dihubungi</h1>
        <p className="dim" role="alert">
          {reason}
        </p>
        <button type="button" className="btn go" disabled={busy} onClick={retry}>
          {busy && <Spinner />}
          Coba lagi
        </button>
      </section>
    </main>
  );
}
