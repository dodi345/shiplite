import qrcode from "qrcode-generator";
import { type FormEvent, useMemo, useState } from "react";
import { api, errorText } from "../api";
import { CodeInput, Field, Spinner } from "../ui/controls";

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

/** onDone: dipanggil setelah penyiapan berhasil (cookie sesi sudah ada); App memuat sesi lengkap dari /api/session. */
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
      setError(errorText(err));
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
      setError("Kata sandi dan pengulangannya tidak sama.");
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
      setError(errorText(err));
    } finally {
      setBusy(false);
    }
  };

  const problem = (
    <p className="err" role="alert">
      {error}
    </p>
  );

  if (!checked) {
    return (
      <main className="gate">
        <form className="card pad" onSubmit={check}>
          <img src="/icon.svg" alt="" />
          <h1>Siapkan panel</h1>
          <p className="dim">
            Masukkan kode penyiapan yang ditampilkan di terminal server pada akhir pemasangan. Untuk
            membuat kode baru, jalankan <code>sudo shiplite panel-setup-code</code>.
          </p>
          <Field label="Kode penyiapan">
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
          </Field>
          {problem}
          <button type="submit" className="btn go" disabled={busy}>
            {busy && <Spinner />}
            {busy ? "Memeriksa…" : "Lanjut"}
          </button>
        </form>
      </main>
    );
  }

  const locked = checked.purpose !== "first";
  return (
    <main className="gate">
      <form className="card pad" onSubmit={finish}>
        <img src="/icon.svg" alt="" />
        <h1>{checked.purpose === "reset" ? `Atur ulang ${checked.username}` : "Buat akun Anda"}</h1>
        <p className="dim">
          Pindai kode QR ini dengan aplikasi autentikator, atau ketik kunci di bawahnya.
        </p>
        {qr && <img className="qr" src={qr} alt="Kode QR untuk aplikasi autentikator" />}
        <p className="mono secret">{(checked.secret.match(/.{1,4}/g) ?? []).join(" ")}</p>
        <Field label="Nama pengguna">
          <input
            name="username"
            autoComplete="username"
            autoCapitalize="none"
            spellCheck={false}
            value={locked ? (checked.username ?? "") : typedName}
            onChange={(event) => setTypedName(event.target.value)}
            readOnly={locked}
            required
          />
        </Field>
        <Field label="Kata sandi" hint="Minimal 12 karakter.">
          <input
            name="password"
            type="password"
            autoComplete="new-password"
            minLength={12}
            required
          />
        </Field>
        <Field label="Ulangi kata sandi">
          <input name="password2" type="password" autoComplete="new-password" required />
        </Field>
        <Field label="Kode 2FA" hint="6 angka dari aplikasi autentikator Anda.">
          <CodeInput name="totp" title="6 angka" required />
        </Field>
        {problem}
        <button type="submit" className="btn go" disabled={busy}>
          {busy && <Spinner />}
          {busy ? "Memeriksa…" : "Simpan dan masuk"}
        </button>
      </form>
    </main>
  );
}
