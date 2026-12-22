import { type FormEvent, useState } from "react";
import { api, errorText } from "../api";
import { CodeInput, Field, Notice, Spinner } from "../ui/controls";

/**
 * onLogin: dipanggil setelah login berhasil (cookie sesi sudah ada); App memuat sesi lengkap dari /api/session.
 * notice: alasan sesi sebelumnya berakhir.
 */
export function LoginPage({
  onLogin,
  notice,
}: {
  onLogin: () => Promise<void>;
  notice: string | null;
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
      setError(errorText(err));
    } finally {
      setBusy(false);
    }
  };

  return (
    <main className="gate">
      <form className="card pad" onSubmit={submit}>
        <img src="/icon.svg" alt="" />
        <h1>Masuk ke Shiplite</h1>
        <p className="dim">Gunakan kata sandi dan kode dari aplikasi autentikator Anda.</p>
        {notice && !error && <Notice status="off">{notice}</Notice>}
        <Field label="Nama pengguna">
          <input
            name="username"
            autoComplete="username"
            autoCapitalize="none"
            spellCheck={false}
            required
          />
        </Field>
        <Field label="Kata sandi">
          <input name="password" type="password" autoComplete="current-password" required />
        </Field>
        <Field label="Kode 2FA">
          <CodeInput name="code" title="6 angka" required />
        </Field>
        <p className="err" role="alert">
          {error}
        </p>
        <button type="submit" className="btn go" disabled={busy}>
          {busy && <Spinner />}
          {busy ? "Memeriksa…" : "Masuk"}
        </button>
      </form>
    </main>
  );
}
