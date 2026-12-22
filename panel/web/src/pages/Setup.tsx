import qrcode from "qrcode-generator";
import { type FormEvent, useMemo, useState } from "react";
import { api } from "../api";
import { Callout } from "../components";
import { IconServer } from "../icons";

type Checked = {
  purpose: "first" | "add" | "reset";
  username: string | null;
  secret: string;
  otpauthUri: string;
};

/** Sama dengan `otpauthUri` di panel/src/auth/totp.ts (label memuat username yang dipilih). */
function otpauthUriFor(secret: string, account: string, issuer = "Shiplite"): string {
  const label = encodeURIComponent(`${issuer}:${account}`);
  return `otpauth://totp/${label}?secret=${secret}&issuer=${encodeURIComponent(issuer)}&algorithm=SHA1&digits=6&period=30`;
}

function qrDataUrl(uri: string): string {
  const qr = qrcode(0, "M");
  qr.addData(uri);
  qr.make();
  return qr.createDataURL(4, 8);
}

/** onDone: dipanggil setelah setup berhasil (cookie sesi sudah ada); App memuat sesi lengkap dari /api/session. */
export function SetupPage({ onDone }: { onDone: () => Promise<void> }) {
  const [code, setCode] = useState("");
  const [checked, setChecked] = useState<Checked | null>(null);
  const [typedName, setTypedName] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const uri = useMemo(() => {
    if (!checked) return null;
    if (checked.purpose !== "first") return checked.otpauthUri;
    const name = typedName.trim();
    return name ? otpauthUriFor(checked.secret, name) : checked.otpauthUri;
  }, [checked, typedName]);
  const qr = useMemo(() => (uri ? qrDataUrl(uri) : null), [uri]);

  const check = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    setBusy(true);
    setError(null);
    try {
      setChecked(await api<Checked>("POST", "/api/setup/check", { code }));
    } catch (err) {
      setError(err instanceof Error ? err.message : "Gagal memeriksa kode");
    } finally {
      setBusy(false);
    }
  };

  const finish = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (!checked) return;
    const form = new FormData(event.currentTarget);
    const password = String(form.get("password") ?? "");
    if (password !== String(form.get("password2") ?? "")) {
      setError("Password dan pengulangannya tidak sama.");
      return;
    }
    setBusy(true);
    setError(null);
    try {
      await api("POST", "/api/setup/finish", {
        code,
        username: checked.username ?? typedName.trim(),
        password,
        totp: String(form.get("totp") ?? ""),
      });
      await onDone();
    } catch (err) {
      setError(err instanceof Error ? err.message : "Gagal membuat admin");
    } finally {
      setBusy(false);
    }
  };

  if (!checked) {
    return (
      <div className="login-wrap">
        <form className="card login" onSubmit={check}>
          <div className="login-head">
            <span className="brand-mark">
              <IconServer />
            </span>
            <div>
              <h1>Setup panel</h1>
              <p className="muted small">
                Masukkan kode setup yang tercetak di terminal server di akhir instalasi. Kode baru:{" "}
                <span className="mono">sudo shiplite panel-setup-code</span>
              </p>
            </div>
          </div>
          <label className="field">
            Kode setup
            <input
              name="code"
              className="mono"
              autoComplete="off"
              autoCapitalize="characters"
              spellCheck={false}
              placeholder="XXXX-XXXX"
              value={code}
              onChange={(event) => setCode(event.target.value)}
              required
            />
          </label>
          {error && <Callout tone="bad">{error}</Callout>}
          <button type="submit" className="btn primary" disabled={busy}>
            {busy ? "Memeriksa…" : "Lanjut"}
          </button>
        </form>
      </div>
    );
  }

  const locked = checked.purpose !== "first";
  return (
    <div className="login-wrap">
      <form className="card login setup" onSubmit={finish}>
        <div className="login-head">
          <span className="brand-mark">
            <IconServer />
          </span>
          <div>
            <h1>
              {checked.purpose === "reset" ? `Atur ulang ${checked.username}` : "Setup panel"}
            </h1>
          </div>
        </div>
        <p className="small">Pindai QR ini dengan aplikasi authenticator, atau ketik kodenya:</p>
        {qr && <img className="qr" src={qr} alt="QR code untuk aplikasi authenticator" />}
        <p className="mono secret">{(checked.secret.match(/.{1,4}/g) ?? []).join(" ")}</p>
        <label className="field">
          Username
          <input
            name="username"
            autoComplete="username"
            value={locked ? (checked.username ?? "") : typedName}
            onChange={(event) => setTypedName(event.target.value)}
            readOnly={locked}
            required
          />
        </label>
        <label className="field">
          Password (minimal 12 karakter)
          <input
            name="password"
            type="password"
            autoComplete="new-password"
            minLength={12}
            required
          />
        </label>
        <label className="field">
          Ulangi password
          <input name="password2" type="password" autoComplete="new-password" required />
        </label>
        <label className="field">
          Kode 2FA dari aplikasi
          <input
            name="totp"
            inputMode="numeric"
            autoComplete="one-time-code"
            pattern="\d{6}"
            maxLength={6}
            placeholder="6 digit"
            required
          />
        </label>
        {error && <Callout tone="bad">{error}</Callout>}
        <button type="submit" className="btn primary" disabled={busy}>
          {busy ? "Memeriksa…" : "Buat admin dan masuk"}
        </button>
      </form>
    </div>
  );
}
