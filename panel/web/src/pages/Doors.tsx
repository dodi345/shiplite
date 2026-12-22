import { type FormEvent, useEffect, useState } from "react";
import { api, type DoorsView } from "../api";
import { useRemote } from "../chart";
import { Callout, Card, ConfirmButton, PageState, Pill } from "../components";
import { useToast, withToast } from "../toast";

type Toast = ReturnType<typeof useToast>;
type Props = { view: DoorsView; reload: () => void; toast: Toast };

/** onDoorsChanged: dipanggil setelah setiap aksi pintu, supaya peringatan pintu di dashboard ikut diperbarui. */
export function DoorsPage({ onDoorsChanged }: { onDoorsChanged?: () => void }) {
  const [pollMs, setPollMs] = useState(60_000);
  const { data, error, reload: reloadDoors } = useRemote<DoorsView>("/api/doors", pollMs);
  // Selama tunnel menyambung, cek lebih sering supaya statusnya berubah sendiri.
  const connecting = data?.tunnel === true && !data.tunnelReady;
  useEffect(() => setPollMs(connecting ? 5_000 : 60_000), [connecting]);
  const toast = useToast();
  const reload = () => {
    reloadDoors();
    onDoorsChanged?.();
  };
  if (!data) return <PageState error={error} />;
  return (
    <div className="stack">
      <TunnelCard view={data} reload={reload} toast={toast} />
      <IpCard view={data} reload={reload} toast={toast} />
      <DomainCard view={data} reload={reload} toast={toast} />
      <AccessCard view={data} reload={reload} toast={toast} />
    </div>
  );
}

function TunnelCard({ view, reload, toast }: Props) {
  const setOpen = (open: boolean) =>
    withToast(
      toast,
      {
        loading: open ? "Membuka pintu tunnel…" : "Menutup pintu tunnel…",
        success: open ? "Pintu tunnel terbuka" : "Pintu tunnel tertutup",
        failure: open ? "Gagal membuka pintu tunnel" : "Gagal menutup pintu tunnel",
      },
      () => api("POST", "/api/doors/tunnel", { open }),
    ).then(reload);

  // Host bisa sudah ada walau tunnel putus; tautan hanya ditampilkan kalau tersambung.
  const url =
    view.tunnel && view.tunnelReady && view.tunnelHost ? `https://${view.tunnelHost}` : null;
  // Pintu IP tanpa IP yang diketahui tidak bisa dibuka, jadi bukan pintu lain (sama dengan engine).
  const otherDoor = view.domain !== null || (view.ipOpen && view.ip !== null);
  const canClose = view.tunnel && view.entry !== "tunnel" && otherDoor;
  return (
    <Card
      title="Pintu tunnel"
      description="Membuka panel lewat Cloudflare tanpa domain dan tanpa akun. Alamatnya acak dan bisa berganti."
      actions={
        !view.tunnel ? (
          <Pill tone="neutral">Tertutup</Pill>
        ) : view.tunnelReady ? (
          <Pill tone="ok">Terbuka</Pill>
        ) : (
          <Pill tone="warn">Menyambung…</Pill>
        )
      }
    >
      <div className="stack">
        {url && (
          <p className="wrap">
            Alamat:{" "}
            <a className="mono" href={url} target="_blank" rel="noreferrer">
              {url}
            </a>
          </p>
        )}
        {view.tunnel && !view.tunnelReady && (
          <p className="muted">Menunggu tunnel tersambung ke Cloudflare.</p>
        )}
        {!view.tunnel && view.access === null && (
          <div>
            <button type="button" className="btn primary" onClick={() => setOpen(true)}>
              Buka pintu tunnel
            </button>
          </div>
        )}
        {!view.tunnel && view.access !== null && (
          <p className="muted small">
            Access aktif: pintu tunnel hanya bisa dibuka dari terminal (sudo shiplite panel-tunnel
            on).
          </p>
        )}
        {canClose && (
          <div>
            <ConfirmButton
              label="Tutup pintu tunnel"
              confirmLabel="Klik lagi untuk menutup"
              onConfirm={() => setOpen(false)}
            />
          </div>
        )}
        {view.telegram !== "on" && (
          <div className="stack wrap">
            <p>Isi Telegram supaya alamat baru sampai ke HP kamu:</p>
            <ol className="steps small">
              <li>
                Buat bot di @BotFather, lalu kirim <code>/start</code> ke bot itu.
              </li>
              <li>
                Isi token bot: <code>sudo shiplite env-set panel TELEGRAM_BOT_TOKEN</code>
              </li>
              <li>
                Cari chat ID: <code>sudo shiplite exec panel node dist/cli/telegram.js chats</code>
              </li>
              <li>
                Isi chat ID: <code>sudo shiplite env-set panel TELEGRAM_CHAT_ID</code>
              </li>
              <li>
                Restart panel: <code>sudo shiplite restart panel</code>
              </li>
            </ol>
          </div>
        )}
      </div>
    </Card>
  );
}

function IpCard({ view, reload, toast }: Props) {
  const setOpen = (open: boolean) =>
    withToast(
      toast,
      {
        loading: open ? "Membuka pintu IP…" : "Menutup pintu IP…",
        success: open ? "Pintu IP terbuka" : "Pintu IP tertutup",
        failure: open ? "Gagal membuka pintu IP" : "Gagal menutup pintu IP",
      },
      () => api("POST", "/api/doors/ip", { open }),
    ).then(reload);

  const canClose = view.ipOpen && view.entry !== "ip" && (view.domain !== null || view.tunnel);
  return (
    <Card
      title="Pintu IP"
      description="Membuka panel lewat alamat IP server, dengan sertifikat Let's Encrypt untuk IP."
      actions={view.ipOpen ? <Pill tone="ok">Terbuka</Pill> : <Pill tone="neutral">Tertutup</Pill>}
    >
      <div className="stack">
        {view.ip ? (
          <p>
            Alamat: <span className="mono">{`https://${view.ip}`}</span>
          </p>
        ) : (
          <p className="muted">IP publik server belum terdeteksi.</p>
        )}
        {!view.ipOpen && view.access === null && (
          <div>
            <button type="button" className="btn primary" onClick={() => setOpen(true)}>
              Buka pintu IP
            </button>
          </div>
        )}
        {!view.ipOpen && view.access !== null && (
          <p className="muted small">
            Access aktif: pintu IP hanya bisa dibuka dari terminal (sudo shiplite panel-ip on).
          </p>
        )}
        {canClose && (
          <div>
            <ConfirmButton
              label="Tutup pintu IP"
              confirmLabel="Klik lagi untuk menutup"
              onConfirm={() => setOpen(false)}
            />
          </div>
        )}
      </div>
    </Card>
  );
}

function DomainCard({ view, reload, toast }: Props) {
  const [domain, setDomain] = useState(view.domain ?? "");
  const [checkResult, setCheckResult] = useState<string | null>(null);
  const [checkError, setCheckError] = useState<string | null>(null);
  const clean = domain.trim().toLowerCase();
  const locked = view.access !== null;

  const save = async (event: FormEvent) => {
    event.preventDefault();
    if (!clean) return;
    const ok = await withToast(
      toast,
      {
        loading: "Memasang domain…",
        success: "Domain terpasang",
        failure: "Gagal memasang domain",
      },
      () => api("POST", "/api/doors/domain", { domain: clean }),
    );
    if (ok) reload();
  };
  const release = async () => {
    const ok = await withToast(
      toast,
      { loading: "Melepas domain…", success: "Domain dilepas", failure: "Gagal melepas domain" },
      () => api("POST", "/api/doors/domain", { domain: null }),
    );
    if (ok) {
      setDomain("");
      reload();
    }
  };
  const check = async () => {
    setCheckResult(null);
    setCheckError(null);
    try {
      const result = await api<{ addresses: string[]; pointsHere: boolean }>(
        "GET",
        `/api/doors/check?domain=${encodeURIComponent(clean)}`,
      );
      setCheckResult(
        result.pointsHere
          ? `Sudah mengarah ke server ini (${result.addresses.join(", ")}).`
          : result.addresses.length === 0
            ? "Record A belum ditemukan."
            : `Belum mengarah ke server ini (sekarang: ${result.addresses.join(", ")}).`,
      );
    } catch (err) {
      setCheckError(err instanceof Error ? err.message : "Gagal memeriksa DNS");
    }
  };

  return (
    <Card
      title="Domain panel"
      description="Buka panel lewat nama domain (misalnya panel.example.com)."
      actions={
        view.domain ? <Pill tone="ok">{view.domain}</Pill> : <Pill tone="neutral">Belum ada</Pill>
      }
    >
      <div className="stack">
        {locked && (
          <Callout tone="info">
            Cloudflare Access aktif, jadi domain tidak bisa diganti atau dilepas. Matikan Access
            dulu.
          </Callout>
        )}
        <form className="row" onSubmit={save}>
          <label className="field grow">
            Domain
            <input
              value={domain}
              onChange={(event) => setDomain(event.target.value)}
              placeholder="panel.example.com"
              autoComplete="off"
              spellCheck={false}
              disabled={locked}
            />
          </label>
          <button
            type="submit"
            className="btn primary"
            disabled={locked || !clean || clean === view.domain}
          >
            {view.domain ? "Ganti domain" : "Pasang domain"}
          </button>
          {view.domain && (
            <ConfirmButton
              label="Lepas domain"
              confirmLabel="Klik lagi untuk melepas"
              disabled={locked}
              onConfirm={release}
            />
          )}
        </form>
        {!view.dnsAuto && (clean || view.domain) && view.ip && (
          <div className="stack">
            <p>
              Buat record A: <span className="mono">{`${clean || view.domain} → ${view.ip}`}</span>
            </p>
            <div className="row">
              <button type="button" className="btn" disabled={!clean} onClick={check}>
                Cek
              </button>
              {checkResult && <span className="small">{checkResult}</span>}
            </div>
            {checkError && <Callout tone="bad">{checkError}</Callout>}
          </div>
        )}
      </div>
    </Card>
  );
}

function AccessCard({ view, reload, toast }: Props) {
  const [teamDomain, setTeamDomain] = useState("");
  const [aud, setAud] = useState("");
  const [error, setError] = useState<string | null>(null);
  const onDomain = view.entry === "domain";

  const enable = async (event: FormEvent) => {
    event.preventDefault();
    setError(null);
    try {
      await api("POST", "/api/doors/access", { teamDomain: teamDomain.trim(), aud: aud.trim() });
      toast.show({ tone: "ok", title: "Access dinyalakan" });
      reload();
    } catch (err) {
      setError(err instanceof Error ? err.message : "Gagal menyalakan Access");
    }
  };
  const disable = async () => {
    const ok = await withToast(
      toast,
      {
        loading: "Mematikan Access…",
        success: "Access dimatikan",
        failure: "Gagal mematikan Access",
      },
      () => api("DELETE", "/api/doors/access"),
    );
    if (ok) reload();
  };

  return (
    <Card
      title="Cloudflare Access"
      description="Lapisan login tambahan di depan panel, hanya untuk pintu domain."
      actions={view.access ? <Pill tone="ok">Nyala</Pill> : <Pill tone="neutral">Mati</Pill>}
    >
      {view.access ? (
        <div className="stack">
          <p>
            Team: <span className="mono">{view.access.teamDomain}</span>
          </p>
          <p className="muted small">Pintu IP tetap tertutup selama Access nyala.</p>
          <div>
            <ConfirmButton
              label="Matikan Access"
              confirmLabel="Klik lagi untuk mematikan"
              onConfirm={disable}
            />
          </div>
        </div>
      ) : (
        <div className="stack">
          <ol className="steps small">
            <li>Di Cloudflare Zero Trust, buat aplikasi Access untuk domain panel.</li>
            <li>Salin team domain (…cloudflareaccess.com) dan AUD aplikasi itu.</li>
            <li>Buka panel lewat domain panel, lalu isi keduanya di sini.</li>
          </ol>
          <p className="muted small">
            Menyalakan Access menutup pintu IP dan pintu tunnel; sesudahnya panel dibuka lewat
            domain.
          </p>
          {!onDomain && (
            <Callout tone="warn">{`Buka panel lewat https://${view.domain ?? "<domain>"} dulu.`}</Callout>
          )}
          <form className="stack" onSubmit={enable}>
            <label className="field">
              Team domain
              <input
                value={teamDomain}
                onChange={(event) => setTeamDomain(event.target.value)}
                placeholder="tim.cloudflareaccess.com"
                autoComplete="off"
                spellCheck={false}
                disabled={!onDomain}
                required
              />
            </label>
            <label className="field">
              AUD
              <input
                value={aud}
                onChange={(event) => setAud(event.target.value)}
                autoComplete="off"
                spellCheck={false}
                disabled={!onDomain}
                required
              />
            </label>
            {error && <Callout tone="bad">{error}</Callout>}
            <div>
              <button type="submit" className="btn primary" disabled={!onDomain}>
                Nyalakan Access
              </button>
            </div>
          </form>
        </div>
      )}
    </Card>
  );
}
