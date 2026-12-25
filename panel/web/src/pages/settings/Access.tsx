import { type FormEvent, type ReactNode, useCallback, useEffect, useState } from "react";
import { ApiError, api, type DoorsView, errorText } from "../../api";
import { answerLost } from "../../lib/backup-outcome";
import { sshCommand } from "../../lib/commands";
import { useToast } from "../../toast";
import { Card, Field, Notice, Pill, Spinner } from "../../ui/controls";
import { CopyButton } from "../../ui/copy";
import { useConfirm } from "../../ui/dialog";
import { FieldProblem, FormDialog } from "../../ui/form-dialog";
import { useLive } from "../app/use-live";
import { RetryNotice } from "../Backups";

type Props = { view: DoorsView; reload: () => void };

/** Ada alamat selain domain yang sedang terbuka. */
const hasOtherWay = ({ tunnel, ipOpen, ip }: DoorsView) => tunnel || (ipOpen && ip !== null);

/** onChanged: peringatan akses di kerangka ikut diperbarui setelah setiap perubahan. */
export function AccessTab({ onChanged }: { onChanged: () => void }) {
  const [everyMs, setEveryMs] = useState(60_000);
  /** Domain yang baru dipasang dari halaman ini; belum tentu sudah dapat dibuka. */
  const [placed, setPlaced] = useState<Placement | null>(null);
  const {
    data,
    error,
    reload: again,
  } = useLive(
    useCallback(() => api<DoorsView>("GET", "/api/doors"), []),
    everyMs,
  );
  // Selama alamat sementara disiapkan, periksa lebih sering agar alamatnya tampil sendiri.
  const connecting = data?.tunnel === true && !data.tunnelReady;
  useEffect(() => setEveryMs(connecting ? 5_000 : 60_000), [connecting]);
  const reload = () => {
    again();
    onChanged();
  };
  const problem = error !== null && (
    <div className="tab-notice">
      <RetryNotice title="Akses panel tidak dapat dibaca" reason={error} onRetry={again} />
    </div>
  );
  if (!data) return problem || <p className="page-state">Memuat…</p>;
  return (
    <>
      {placed && (
        <div className="tab-notice">
          <Notice
            status={placed.sure ? "off" : "warn"}
            title={
              placed.sure
                ? `Panel sekarang memakai domain ${placed.domain}`
                : "Belum diketahui apakah domain panel sudah diganti"
            }
            action={
              <a
                className="btn sm"
                href={`https://${placed.domain}`}
                target="_blank"
                rel="noreferrer"
              >
                Buka alamat baru
              </a>
            }
          >
            {placed.from !== null &&
              (placed.sure
                ? `https://${placed.from} tidak lagi berfungsi. `
                : `Jawaban server tidak diterima. Jika sudah diganti, https://${placed.from} tidak lagi berfungsi. `)}
            {placed.from === null && !placed.sure && "Jawaban server tidak diterima. "}
            Buka alamat baru untuk memastikannya berfungsi. Penerbitan sertifikat dapat memerlukan
            beberapa menit.
          </Notice>
        </div>
      )}
      {problem}
      <Card title="Akses panel" text="Alamat yang dapat digunakan untuk membuka panel ini.">
        <ul className="list">
          <DomainRow view={data} reload={reload} onPlaced={setPlaced} />
          <TunnelRow view={data} reload={reload} />
          <IpRow view={data} reload={reload} />
          <SshRow view={data} />
        </ul>
      </Card>
      <AccessCard view={data} reload={reload} />
    </>
  );
}

function Row({
  name,
  using,
  children,
  actions,
}: {
  name: string;
  /** Alamat yang sedang dipakai untuk membuka halaman ini. */
  using: boolean;
  children: ReactNode;
  actions?: ReactNode;
}) {
  return (
    <li>
      <div className="door">
        <div className="door-name">
          <strong>{name}</strong>
          {using && <Pill status="ok">Sedang digunakan</Pill>}
        </div>
        {children}
      </div>
      {actions && <div className="acts">{actions}</div>}
    </li>
  );
}

const Address = ({ url }: { url: string }) => (
  <p>
    <a className="mono" href={url} target="_blank" rel="noreferrer">
      {url}
    </a>
  </p>
);

/** `sure` = false: jawabannya tidak diterima, biasanya karena halaman ini dibuka melalui domain yang diganti. */
type Placement = { domain: string; from: string | null; sure: boolean };
type Placed = { onPlaced: (change: Placement) => void };

function DomainRow({ view, reload, onPlaced }: Props & Placed) {
  const [editing, setEditing] = useState(false);
  const confirm = useConfirm();
  const toast = useToast();
  const { domain, access, entry } = view;
  const using = entry === "domain";
  const release = () =>
    confirm({
      title: "Lepas domain panel?",
      text: `Panel tidak lagi dapat dibuka melalui ${domain}.`,
      action: "Lepas domain",
      danger: true,
      run: async () => {
        await api("POST", "/api/doors/domain", { domain: null });
        toast.show({ tone: "ok", title: "Domain panel telah dilepas" });
        reload();
      },
    });
  // Melepas satu-satunya jalan masuk mengunci semua orang di luar.
  const otherWay = hasOtherWay(view);
  return (
    <>
      <Row
        name="Domain"
        using={using}
        actions={
          access === null && (
            <>
              {domain !== null && !using && otherWay && (
                <button type="button" className="btn sm" onClick={release}>
                  Lepas
                </button>
              )}
              <button type="button" className="btn sm" onClick={() => setEditing(true)}>
                {domain === null ? "Pasang domain" : "Ganti domain"}
              </button>
            </>
          )
        }
      >
        {domain === null ? (
          <p className="dim">Belum dipasang</p>
        ) : (
          <Address url={`https://${domain}`} />
        )}
        {access !== null && (
          <p className="dim sm-t">
            Tidak dapat diubah selama Cloudflare Access aktif. Nonaktifkan Access terlebih dahulu.
          </p>
        )}
      </Row>
      {editing && (
        <DomainDialog
          view={view}
          reload={reload}
          onPlaced={onPlaced}
          onClose={() => setEditing(false)}
        />
      )}
    </>
  );
}

const CONFIRM_SSH = "Saya dapat membuka panel melalui SSH";

function DomainDialog({
  view,
  reload,
  onPlaced,
  onClose,
}: Props & Placed & { onClose: () => void }) {
  const [typed, setTyped] = useState(view.domain ?? "");
  const [checking, setChecking] = useState(false);
  const [result, setResult] = useState<string | null>(null);
  const [agreed, setAgreed] = useState(false);
  /** Server menolak: keadaannya sudah berubah sejak halaman ini dimuat. */
  const [refused, setRefused] = useState(false);
  const toast = useToast();
  const openTunnel = useOpenTunnel(reload);
  const domain = typed.trim().toLowerCase();
  const { domain: old, entry, tunnel, tunnelReady, tunnelHost } = view;
  // Aturan yang sama dengan POST /api/doors/domain.
  const using = entry === "domain";
  const locking = old !== null && (using || !hasOtherWay(view) || refused);

  const check = async () => {
    setChecking(true);
    setResult(null);
    try {
      const { addresses, pointsHere } = await api<{ addresses: string[]; pointsHere: boolean }>(
        "GET",
        `/api/doors/check?domain=${encodeURIComponent(domain)}`,
      );
      if (pointsHere) setResult("Domain sudah mengarah ke server ini.");
      else if (addresses.length === 0) setResult("Catatan A belum ditemukan.");
      else setResult(`Domain masih mengarah ke ${addresses.join(", ")}.`);
    } catch (error) {
      setResult(errorText(error));
    }
    setChecking(false);
  };

  return (
    <FormDialog
      title={old === null ? "Pasang domain panel" : "Ganti domain panel"}
      text={
        <>
          {old !== null && (
            <strong>https://{old} langsung berhenti berfungsi setelah domain diganti. </strong>
          )}
          {view.dnsAuto
            ? "Catatan DNS dan sertifikatnya dibuat otomatis."
            : "Sertifikatnya dibuat otomatis setelah domain mengarah ke server ini."}
        </>
      }
      action={old === null ? "Pasang domain" : "Ganti domain"}
      danger={locking}
      // With automatic DNS the server waits for the new record. Closing would invite a second request meanwhile.
      hold
      {...(view.dnsAuto
        ? { busyAction: "Menunggu DNS…", busyText: "Menunggu DNS siap, paling lama satu menit." }
        : { busyText: "Memasang domain di server…" })}
      check={() => {
        if (domain === "") throw new FieldProblem("domain", "Isi nama domainnya.");
        if (domain === old)
          throw new FieldProblem("domain", "Domain ini sudah digunakan oleh panel.");
        if (locking && !agreed)
          throw new FieldProblem("confirmSsh", `Centang "${CONFIRM_SSH}" untuk melanjutkan.`);
      }}
      run={async () => {
        try {
          await api("POST", "/api/doors/domain", { domain, confirmSsh: locking && agreed });
        } catch (error) {
          if (error instanceof ApiError && error.status === 409) setRefused(true);
          if (!answerLost(error)) {
            // The doors may have changed while the server waited.
            reload();
            throw error;
          }
          onPlaced({ domain, from: old, sure: false });
          reload();
          return;
        }
        toast.show({
          tone: "info",
          title: old === null ? "Domain panel telah dipasang" : "Domain panel telah diganti",
        });
        onPlaced({ domain, from: old, sure: true });
        reload();
      }}
      onClose={onClose}
    >
      {(field) => (
        <>
          <Field label="Domain">
            <input
              value={typed}
              onChange={(event) => {
                setTyped(event.target.value);
                setResult(null);
              }}
              placeholder="panel.example.com"
              autoComplete="off"
              autoCapitalize="none"
              spellCheck={false}
              {...field("domain")}
            />
          </Field>
          {!view.dnsAuto && view.ip && (
            <div className="door-dns">
              <p className="dim">
                Di penyedia domain Anda, buat catatan A untuk {domain || "domain ini"} dengan nilai{" "}
                <span className="mono">{view.ip}</span>.
              </p>
              <div className="acts">
                <button
                  type="button"
                  className="btn sm"
                  disabled={domain === "" || checking}
                  onClick={check}
                >
                  {checking && <Spinner />}
                  Periksa DNS
                </button>
                <span role="status">{result}</span>
              </div>
            </div>
          )}
          {locking && (
            <>
              <Notice
                status="warn"
                title="Anda dapat kehilangan akses ke panel"
                action={
                  !tunnel && (
                    <button
                      type="button"
                      className="btn sm"
                      aria-disabled={field("confirmSsh").readOnly}
                      onClick={() => {
                        if (field("confirmSsh").readOnly) return;
                        onClose();
                        openTunnel();
                      }}
                    >
                      Buka alamat sementara
                    </button>
                  )
                }
              >
                {using
                  ? "Anda sedang membuka panel melalui domain yang akan diganti. "
                  : "Belum ada alamat lain yang terbuka. "}
                {tunnel && tunnelReady && tunnelHost ? (
                  <>
                    Sebaiknya ganti domain dari alamat sementara:{" "}
                    <a href={`https://${tunnelHost}`} target="_blank" rel="noreferrer">
                      https://{tunnelHost}
                    </a>
                  </>
                ) : (
                  "Sebaiknya buka alamat sementara terlebih dahulu, lalu ganti domain dari alamat itu."
                )}
              </Notice>
              <label className="c">
                <input
                  type="checkbox"
                  checked={agreed}
                  onChange={(event) => setAgreed(event.target.checked)}
                  name="confirmSsh"
                />
                <span>{CONFIRM_SSH}</span>
              </label>
            </>
          )}
        </>
      )}
    </FormDialog>
  );
}

const TERMINAL = "Selama Cloudflare Access aktif, hanya dapat dibuka dari terminal server:";

async function setTunnel(open: boolean, reload: () => void) {
  await api("POST", "/api/doors/tunnel", { open });
  reload();
}

function useOpenTunnel(reload: () => void) {
  const confirm = useConfirm();
  return () =>
    confirm({
      title: "Buka alamat sementara?",
      text: "Halaman masuk dapat diakses siapa pun yang mengetahui alamatnya, tanpa perlindungan Cloudflare Access.",
      action: "Buka alamat",
      run: () => setTunnel(true, reload),
    });
}

/** Alamat biasanya tersedia dalam beberapa detik. */
const TUNNEL_SLOW_MS = 60_000;
/** Sama dengan checkTunnel di engine/lib/doctor.js. */
const TUNNEL_FIX = "sudo systemctl restart shiplite-tunnel";

function TunnelPending() {
  const [slow, setSlow] = useState(false);
  useEffect(() => {
    const timer = setTimeout(() => setSlow(true), TUNNEL_SLOW_MS);
    return () => clearTimeout(timer);
  }, []);
  return (
    <div role="status">
      {slow ? (
        <>
          <p className="dim">
            Alamat belum tersedia setelah satu menit. Layanannya mungkin tidak berjalan, atau server
            tidak dapat menghubungi Cloudflare. Jalankan perintah berikut di terminal server, lalu
            tunggu sebentar.
          </p>
          <div className="command">
            <code>{TUNNEL_FIX}</code>
            <CopyButton what="Perintah" value={TUNNEL_FIX} />
          </div>
        </>
      ) : (
        <p className="dim job-state">
          <Spinner /> Menyiapkan alamat di Cloudflare…
        </p>
      )}
    </div>
  );
}

function TunnelRow({ view, reload }: Props) {
  const confirm = useConfirm();
  const open = useOpenTunnel(reload);
  const { tunnel, tunnelReady, tunnelHost, access, entry } = view;
  const using = entry === "tunnel";
  const otherWay = view.domain !== null || (view.ipOpen && view.ip !== null);
  const close = () =>
    confirm({
      title: "Tutup alamat sementara?",
      text: "Alamat yang sekarang tidak dapat digunakan lagi. Alamat berikutnya akan berbeda.",
      action: "Tutup alamat",
      run: () => setTunnel(false, reload),
    });
  return (
    <Row
      name="Alamat sementara"
      using={using}
      actions={
        tunnel
          ? !using &&
            otherWay && (
              <button type="button" className="btn sm" onClick={close}>
                Tutup
              </button>
            )
          : access === null && (
              <button type="button" className="btn sm" onClick={open}>
                Buka
              </button>
            )
      }
    >
      {!tunnel && <p className="dim">Tertutup. Tidak memerlukan domain maupun akun Cloudflare.</p>}
      {!tunnel && access !== null && (
        <p className="dim sm-t">
          {TERMINAL} <code>sudo shiplite panel-tunnel on</code>
        </p>
      )}
      {tunnel && tunnelReady && tunnelHost && (
        <>
          <Address url={`https://${tunnelHost}`} />
          <p className="dim sm-t">
            Terbuka bagi siapa pun yang mengetahui alamatnya. Alamatnya dapat berubah sewaktu-waktu.
          </p>
        </>
      )}
      {tunnel && !(tunnelReady && tunnelHost) && <TunnelPending />}
      {tunnel && !using && !otherWay && <OnlyWay />}
    </Row>
  );
}

function IpRow({ view, reload }: Props) {
  const confirm = useConfirm();
  const { ip, ipOpen, access, entry } = view;
  const using = entry === "ip";
  const otherWay = view.domain !== null || view.tunnel;
  const set = async (open: boolean) => {
    await api("POST", "/api/doors/ip", { open });
    reload();
  };
  const open = () =>
    confirm({
      title: "Buka akses melalui alamat IP?",
      text: "Halaman masuk dapat diakses siapa pun yang mengetahui alamat IP server ini.",
      action: "Buka akses",
      run: () => set(true),
    });
  const close = () =>
    confirm({
      title: "Tutup akses melalui alamat IP?",
      text: `Panel tidak lagi dapat dibuka melalui https://${ip}.`,
      action: "Tutup akses",
      run: () => set(false),
    });
  return (
    <Row
      name="Alamat IP"
      using={using}
      actions={
        ipOpen
          ? !using &&
            otherWay && (
              <button type="button" className="btn sm" onClick={close}>
                Tutup
              </button>
            )
          : access === null &&
            ip !== null && (
              <button type="button" className="btn sm" onClick={open}>
                Buka
              </button>
            )
      }
    >
      {ip === null && <p className="dim">Alamat IP publik server ini belum diketahui.</p>}
      {ip !== null && ipOpen && <Address url={`https://${ip}`} />}
      {ip !== null && !ipOpen && <p className="dim">Tertutup</p>}
      {!ipOpen && access !== null && (
        <p className="dim sm-t">
          {TERMINAL} <code>sudo shiplite panel-ip on</code>
        </p>
      )}
      {ip !== null && ipOpen && !using && !otherWay && <OnlyWay />}
    </Row>
  );
}

const OnlyWay = () => (
  <p className="dim sm-t">
    Tidak dapat ditutup karena belum ada alamat lain. Pasang domain terlebih dahulu.
  </p>
);

function SshRow({ view }: { view: DoorsView }) {
  const command = sshCommand(view.ip);
  return (
    <Row name="Melalui SSH" using={view.entry === "local"}>
      <p className="dim">
        Selalu tersedia untuk keadaan darurat. Jalankan perintah ini di komputer Anda, lalu buka
        http://localhost:4600.
      </p>
      <div className="command">
        <code>{command}</code>
        <CopyButton what="Perintah SSH" value={command} />
      </div>
    </Row>
  );
}

// ---- Cloudflare Access ------------------------------------------------------------------------

function AccessCard({ view, reload }: Props) {
  const confirm = useConfirm();
  const toast = useToast();
  const [teamDomain, setTeamDomain] = useState("");
  const [aud, setAud] = useState("");
  const [problem, setProblem] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const { access, domain, entry } = view;

  const enable = async (event: FormEvent) => {
    event.preventDefault();
    if (busy) return;
    if (!teamDomain.trim() || !aud.trim()) return setProblem("Isi team domain dan AUD.");
    setProblem(null);
    setBusy(true);
    try {
      await api("POST", "/api/doors/access", { teamDomain: teamDomain.trim(), aud: aud.trim() });
      toast.show({ tone: "ok", title: "Cloudflare Access telah aktif" });
      reload();
    } catch (error) {
      setProblem(errorText(error));
    }
    setBusy(false);
  };
  const disable = () =>
    confirm({
      title: "Nonaktifkan Cloudflare Access?",
      text: "Halaman masuk panel dapat dibuka siapa pun yang mengetahui domainnya. Kata sandi dan kode 2FA tetap diperlukan.",
      action: "Nonaktifkan",
      danger: true,
      run: async () => {
        await api("DELETE", "/api/doors/access", {});
        toast.show({ tone: "ok", title: "Cloudflare Access telah dinonaktifkan" });
        reload();
      },
    });

  return (
    <Card
      title="Cloudflare Access"
      text="Pemeriksaan tambahan dari Cloudflare sebelum halaman masuk, khusus untuk domain panel."
      actions={access ? <Pill status="ok">Aktif</Pill> : <Pill status="off">Tidak aktif</Pill>}
      footer={
        access && (
          <>
            <span>
              Team domain: <span className="mono">{access.teamDomain}</span>
            </span>
            <button type="button" className="btn sm risk" onClick={disable}>
              Nonaktifkan
            </button>
          </>
        )
      }
      pad={!access}
    >
      {!access && (
        <>
          <ol className="numbered">
            <li>Di Cloudflare Zero Trust, buat aplikasi Access untuk domain panel.</li>
            <li>Salin team domain dan AUD dari aplikasi tersebut.</li>
            <li>Buka panel melalui domainnya, lalu isi keduanya di sini.</li>
          </ol>
          {entry === "domain" ? (
            <form onSubmit={enable} noValidate>
              <div className="pair">
                <Field label="Team domain">
                  <input
                    value={teamDomain}
                    onChange={(event) => setTeamDomain(event.target.value)}
                    placeholder="tim.cloudflareaccess.com"
                    autoComplete="off"
                    autoCapitalize="none"
                    spellCheck={false}
                  />
                </Field>
                <Field label="AUD">
                  <input
                    value={aud}
                    onChange={(event) => setAud(event.target.value)}
                    autoComplete="off"
                    autoCapitalize="none"
                    spellCheck={false}
                  />
                </Field>
              </div>
              <p className="err" role="alert">
                {problem}
              </p>
              <div className="acts door-enable">
                <button type="submit" className="btn go" aria-disabled={busy}>
                  {busy && <Spinner />}
                  Aktifkan Access
                </button>
                <span className="dim sm-t">
                  Alamat sementara dan alamat IP akan ditutup. Setelah itu panel hanya dibuka
                  melalui domain.
                </span>
              </div>
            </form>
          ) : (
            <Notice status="off" title="Access diaktifkan dari domain panel">
              {domain === null
                ? "Pasang domain panel terlebih dahulu, lalu buka panel melalui domain tersebut."
                : `Buka panel melalui https://${domain}, lalu kembali ke halaman ini.`}
            </Notice>
          )}
        </>
      )}
    </Card>
  );
}
