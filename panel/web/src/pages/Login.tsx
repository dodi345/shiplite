import { type FormEvent, useState } from "react";
import { api } from "../api";
import { Callout } from "../components";
import { IconServer } from "../icons";

/** onLogin: dipanggil setelah login berhasil (cookie sesi sudah ada); App memuat sesi lengkap dari /api/session. */
export function LoginPage({
  onLogin,
  firstAdmin,
}: {
  onLogin: () => Promise<void>;
  firstAdmin?: boolean;
}) {
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const submit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const form = new FormData(event.currentTarget);
    setBusy(true);
    setError(null);
    try {
      await api("POST", "/api/login", {
        username: String(form.get("username") ?? ""),
        password: String(form.get("password") ?? ""),
        code: String(form.get("code") ?? ""),
      });
      await onLogin();
    } catch (err) {
      setError(err instanceof Error ? err.message : "Gagal masuk");
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="login-wrap">
      <form className="card login" onSubmit={submit}>
        <div className="login-head">
          <span className="brand-mark">
            <IconServer />
          </span>
          <div>
            <h1>Masuk ke panel server</h1>
            <p className="muted small">Password dan kode dari aplikasi authenticator.</p>
          </div>
        </div>
        <label className="field">
          Username
          <input name="username" autoComplete="username" required />
        </label>
        <label className="field">
          Password
          <input name="password" type="password" autoComplete="current-password" required />
        </label>
        <label className="field">
          Kode 2FA
          <input
            name="code"
            inputMode="numeric"
            autoComplete="one-time-code"
            pattern="\d{6}"
            maxLength={6}
            placeholder="6 digit"
            required
          />
        </label>
        {firstAdmin && (
          <Callout tone="info">
            Belum ada admin. Buka halaman setup dan masukkan kode dari terminal.{" "}
            <a href="/setup">Ke halaman setup</a>
          </Callout>
        )}
        {error && <Callout tone="bad">{error}</Callout>}
        <button type="submit" className="btn primary" disabled={busy}>
          {busy ? "Memeriksa…" : "Masuk"}
        </button>
      </form>
    </div>
  );
}
