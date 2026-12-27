import { Fragment, useEffect, useRef, useState } from "react";
import { Link } from "react-router";
import {
  type Cert,
  type DnsStatus,
  type DnsZone,
  errorText,
  getDns,
  getOriginPlan,
  type JobView,
  moveOrigin,
  type OriginPlan,
  syncDns,
} from "../api";
import {
  conflictText,
  type DomainDns,
  knownZones,
  manualDomains,
  oncePerDomain,
  outsideText,
  syncResult,
} from "../lib/dns-words";
import { joinWords } from "../lib/runtime-rules";
import { useOverview } from "../overview";
import { useSession } from "../session";
import { useToast } from "../toast";
import { CertPill, CertProblem } from "../ui/cert";
import { Card, Empty, Field, Notice, PageHead, Pill, Spinner, type Status } from "../ui/controls";
import { FieldProblem, FormDialog } from "../ui/form-dialog";
import { JobButton, useJob, useJobsEnded } from "../ui/jobs";
import { type Column, Table } from "../ui/table";
import { useLive } from "./app/use-live";
import { RetryNotice } from "./Backups";
import { ManualDomains } from "./domains/ManualDomains";
import { ModeDialog } from "./domains/ModeDialog";
import { useServerAddress } from "./domains/use-server-address";

type Configured = Extract<DnsStatus, { configured: true }>;
type State = DnsZone["domains"][number]["state"] | "outside";
type Row = { domain: string; apps: string[]; state: State; reason: string | null };

const STATES: Record<State, [Status, string]> = {
  ok: ["ok", "Terhubung"],
  create: ["warn", "Belum ada"],
  fix: ["warn", "Perlu diperbaiki"],
  adopt: ["warn", "Dibuat manual"],
  conflict: ["bad", "Konflik DNS"],
  outside: ["warn", "Perlu tindakan"],
};

/** Apa artinya dan apa yang perlu dilakukan; null = tidak ada. */
function advice({ state, reason }: Row, status: Configured): string | null {
  if (state === "create")
    return "Catatan DNS untuk domain ini belum dibuat. Pilih Sinkronkan DNS untuk membuatnya.";
  if (state === "fix")
    return "Catatan DNS-nya tidak sesuai lagi. Pilih Sinkronkan DNS untuk memperbaikinya.";
  if (state === "adopt")
    return "Sudah mengarah ke server ini melalui catatan yang dibuat manual. Sinkronkan DNS mengganti catatan tersebut dengan catatan yang diatur otomatis.";
  if (state === "conflict") return conflictText(reason);
  if (state === "outside") return outsideText(status);
  return null;
}

export function DomainsPage() {
  const toast = useToast();
  const { data, error, loading, reload } = useLive(getDns, null);
  const ip = useServerAddress(data, error);
  const frozen = useSession().space?.frozen === true;
  const apps = useOverview().data?.apps ?? null;
  const [plan, setPlan] = useState<OriginPlan | null>(null);
  const [change, setChange] = useState<DomainDns | null>(null);
  const status = data?.configured ? data : null;
  // Without Cloudflare the domains come from the app list, which has its own request.
  const manual = data && (status || apps) ? manualDomains(data, apps ?? []) : null;
  const automatic = status
    ? status.outside.length + status.zones.flatMap(({ domains }) => domains).length
    : 0;
  // Proses yang baru selesai dapat mengubah DNS.
  useJobsEnded(reload);
  const synced = (job: JobView) => {
    const result = status && syncResult(job, status);
    if (result) toast.show(result);
    return result !== null;
  };

  return (
    <>
      <PageHead
        title="Domain"
        text="Alamat aplikasi Anda. DNS-nya diatur otomatis melalui Cloudflare, atau manual oleh Anda."
        actions={
          data &&
          (!status ? (
            <Link className="btn" to="/connections/cloudflare">
              Hubungkan Cloudflare
            </Link>
          ) : (
            <>
              <Link className="btn" to="/connections/cloudflare">
                Atur Cloudflare
              </Link>
              <JobButton type="dns-sync" start={() => syncDns()} onDone={synced} go>
                Sinkronkan DNS
              </JobButton>
            </>
          ))
        }
      />
      {error !== null && (
        <RetryNotice title="Keadaan DNS tidak dapat dibaca" reason={error} onRetry={reload} />
      )}
      {!data && loading && <p className="page-state">Memeriksa DNS di Cloudflare…</p>}
      {data && !manual && <p className="page-state">Memuat…</p>}
      {status && <ZoneNotices status={status} onPlan={setPlan} />}
      {status && automatic > 0 && <DomainTable status={status} onMode={setChange} />}
      {data && manual && manual.length > 0 && (
        <ManualDomains items={manual} dns={data} ip={ip} onMode={setChange} />
      )}
      {manual?.length === 0 && automatic === 0 && (
        <Card>
          <Empty
            title="Belum ada domain"
            action={
              !frozen && (
                <Link className="btn" to="/apps/new">
                  Tambah aplikasi
                </Link>
              )
            }
          >
            Domain tampil di sini setelah aplikasi yang menggunakannya selesai di-deploy.
          </Empty>
        </Card>
      )}
      {change !== null && (
        <ModeDialog change={change} onChanged={reload} onClose={() => setChange(null)} />
      )}
      {plan !== null && <MoveDialog plan={plan} onClose={() => setPlan(null)} />}
    </>
  );
}

/** Keadaan yang mengenai semua domain di satu zona. */
function ZoneNotices({
  status,
  onPlan,
}: {
  status: Configured;
  onPlan: (plan: OriginPlan) => void;
}) {
  const [reading, setReading] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);
  const alive = useRef(false);
  useEffect(() => {
    alive.current = true;
    return () => {
      alive.current = false;
    };
  }, []);
  // Selalu dibaca saat dialognya dibuka: isinya berubah setiap kali aplikasi atau DNS berubah.
  const move = async () => {
    if (reading) return;
    setReading(true);
    setProblem(null);
    try {
      const plan = await getOriginPlan();
      if (!alive.current) return;
      if (plan.moves.length > 0) onPlan(plan);
      else setProblem("Tidak ada catatan yang perlu dipindahkan. Muat ulang halaman ini.");
    } catch (error) {
      if (!alive.current) return;
      setProblem(errorText(error));
    }
    setReading(false);
  };
  const away = status.zones.filter(({ origin }) => origin.kind === "elsewhere");
  return (
    <>
      {away.length > 0 && (
        <Notice
          status="warn"
          title={`${joinWords(away.map(({ name }) => name))} masih mengarah ke server lain`}
          action={
            <button type="button" className="btn sm" aria-disabled={reading} onClick={move}>
              {reading && <Spinner />}
              Pindahkan ke server ini
            </button>
          }
        >
          Pengunjung dilayani oleh {joinWords(away.map(({ origin }) => origin.ip ?? "server lain"))}
          , bukan oleh server ini ({status.originIp}).
        </Notice>
      )}
      {away.length > 0 && problem !== null && (
        <RetryNotice
          title="Rencana pemindahan tidak dapat dibuat"
          reason={problem}
          onRetry={move}
        />
      )}
      {status.zones.map(({ name, status: active, ssl, origin }) => (
        <div key={name}>
          {origin.kind === "foreign" && (
            <Notice status="bad" title={`Konflik DNS di ${name}`}>
              Catatan origin.{name} tidak dibuat oleh Shiplite. Hapus catatan tersebut di
              Cloudflare, lalu sinkronkan DNS.
            </Notice>
          )}
          {active !== "active" && (
            <Notice status="warn" title={`${name} belum aktif di Cloudflare`}>
              Ganti nameserver domain ini di penyedia domain Anda sesuai petunjuk di Cloudflare.
            </Notice>
          )}
          {(ssl === "off" || ssl === "flexible") && (
            <Notice status="bad" title={`Mode SSL ${name} belum sesuai`}>
              Deployment ditolak sampai modenya diganti. Pilih Full (strict) di Cloudflare ›
              SSL/TLS.
            </Notice>
          )}
        </div>
      ))}
    </>
  );
}

/** Domains that Shiplite manages, or would manage if their zone were there. */
function DomainTable({
  status,
  onMode,
}: {
  status: Configured;
  onMode: (change: DomainDns) => void;
}) {
  const certs = useOverview().data?.certs ?? [];
  const certOf = (domain: string): Cert | undefined => certs.find((c) => c.domain === domain);
  const rows: Row[] = oncePerDomain([
    ...status.zones.flatMap(({ domains }) => domains),
    ...status.outside.map((item) => ({ ...item, state: "outside" as const, reason: null })),
  ]);
  const columns: Column<Row>[] = [
    {
      label: "Domain",
      cell: ({ domain }) => (
        <a className="n" href={`https://${domain}`} target="_blank" rel="noreferrer">
          {domain}
        </a>
      ),
    },
    {
      label: "Aplikasi",
      cell: ({ apps }) =>
        apps.map((app, i) => (
          <Fragment key={app}>
            {i > 0 && ", "}
            <Link to={`/apps/${app}`}>{app}</Link>
          </Fragment>
        )),
    },
    {
      label: "Status DNS",
      cell: (row) => {
        const [tone, label] = STATES[row.state];
        const text = advice(row, status);
        return (
          <div className="state-cell">
            <Pill status={tone}>{label}</Pill>
            {text && <p className="dim sm-t">{text}</p>}
          </div>
        );
      },
    },
    {
      label: "Sertifikat",
      cell: ({ domain }) => {
        const cert = certOf(domain);
        if (!cert) return <span className="dim">Belum diperiksa</span>;
        return (
          <div className="state-cell">
            <CertPill cert={cert} />
            <CertProblem cert={cert} />
          </div>
        );
      },
    },
    {
      label: "Ubah mode",
      kind: "actions",
      cell: ({ domain }) => (
        <button type="button" className="btn sm" onClick={() => onMode({ domain, mode: "manual" })}>
          Ubah ke manual<span className="sr-only"> {domain}</span>
        </button>
      ),
    },
  ];
  const zones = knownZones(status);
  return (
    <Card
      footer={
        <span>
          {zones.length > 0
            ? `Akun Cloudflare terhubung dengan ${zones.length} zona: ${joinWords(zones)}.`
            : "Token Cloudflare belum mencakup domain yang digunakan aplikasi Anda."}
        </span>
      }
    >
      <Table
        label="Domain"
        className="dns-table"
        columns={columns}
        rows={rows}
        rowKey={({ domain }) => domain}
      />
    </Card>
  );
}

const CONFIRM = "PINDAH";

function MoveDialog({ plan, onClose }: { plan: OriginPlan; onClose: () => void }) {
  const { moves, notHere, missingCertificates } = plan;
  const incomplete = notHere.length > 0 || missingCertificates.length > 0;
  const [typed, setTyped] = useState("");
  const [force, setForce] = useState(false);
  const { begin } = useJob();
  return (
    <FormDialog
      title="Pindahkan domain ke server ini?"
      text="Semua pengunjung domain berikut akan dilayani oleh server ini."
      action="Pindahkan ke server ini"
      danger={incomplete}
      code
      check={() => {
        if (incomplete && !force)
          throw new FieldProblem("force", "Centang persetujuan terlebih dahulu.");
        if (typed.trim() !== CONFIRM)
          throw new FieldProblem("confirm", `Teks harus sama persis: ${CONFIRM}`);
      }}
      run={async ({ code }) => {
        await begin(moveOrigin({ confirm: CONFIRM, force, code }));
      }}
      onClose={onClose}
    >
      {(field) => (
        <>
          <ul className="plan">
            {moves.map(({ recordId, zone, from, to, apps }) => (
              <li key={recordId}>
                <strong>{zone}</strong>
                <span className="dim num">
                  {from} → {to}
                </span>
                <span className="dim">
                  {apps.length > 0 ? `Aplikasi: ${joinWords(apps)}` : "Belum ada aplikasi di sini"}
                </span>
              </li>
            ))}
          </ul>
          {notHere.length > 0 && (
            <Notice status="warn" title="Belum ada di server ini">
              {joinWords(notHere)} akan berhenti melayani pengunjung sampai di-deploy di server ini.
            </Notice>
          )}
          {missingCertificates.length > 0 && (
            <Notice status="warn" title="Sertifikat belum tersedia">
              {joinWords(missingCertificates)} menampilkan kesalahan sampai sertifikatnya
              diterbitkan, biasanya dalam beberapa menit.
            </Notice>
          )}
          {incomplete && (
            <label className="c">
              <input
                type="checkbox"
                checked={force}
                onChange={(event) => setForce(event.target.checked)}
                name="force"
              />
              <span>Saya memahami akibatnya dan tetap ingin memindahkan</span>
            </label>
          )}
          <Field
            label={
              <span>
                Ketik <strong>{CONFIRM}</strong> untuk melanjutkan
              </span>
            }
          >
            <input
              value={typed}
              onChange={(event) => setTyped(event.target.value)}
              autoComplete="off"
              autoCapitalize="characters"
              spellCheck={false}
              {...field("confirm")}
            />
          </Field>
        </>
      )}
    </FormDialog>
  );
}
