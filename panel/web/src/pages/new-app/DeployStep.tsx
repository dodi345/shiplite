import { useCallback, useState } from "react";
import { Link } from "react-router";
import { type AppDetail, getDns, getEnv } from "../../api";
import { ago, followed, sentence } from "../../format";
import { IconExternal } from "../../icons";
import { checkSettled, type DomainDns, knownZones, zoneOf } from "../../lib/dns-words";
import { type AppForm, needsPortVariable } from "../../lib/manifest";
import { Card, Notice, Spinner, Tick } from "../../ui/controls";
import { useUnlock } from "../../ui/dialog";
import { siteUrl, versionTitle } from "../app/actions";
import { Paste } from "../app/Env";
import { useLive } from "../app/use-live";
import { ManualRecord } from "../domains/ManualRecord";
import { useDomainCheck } from "../domains/use-domain-check";
import { useServerAddress } from "../domains/use-server-address";
import { readDraft, recentFailure, setupPath } from "./draft";

/** Langkah 3: variabel (opsional), lalu menunggu deployment pertama. `detail` diperbarui oleh halamannya. */
export function DeployStep({
  app,
  form,
  dns,
  detail,
  error,
}: {
  app: string;
  form: AppForm | null;
  dns: DomainDns[];
  detail: AppDetail | null;
  error: string | null;
}) {
  if (detail?.current) return <Success app={detail} />;
  const failed = recentFailure(readDraft(app), detail?.lastDeploy ?? null);
  return (
    <>
      {failed && (
        <div className="new-gap">
          <Notice
            status="bad"
            title="Deployment pertama gagal"
            action={
              <Link className="btn sm" to={`/apps/${app}/deployments`}>
                Lihat deployment
              </Link>
            }
          >
            {sentence(failed.error)} ({ago(failed.at)})
          </Notice>
        </div>
      )}
      {form?.type !== "static" && <Variables app={app} form={form} />}
      {dns
        .filter(({ mode }) => mode === "manual")
        .map(({ domain }) => (
          <NewDomain key={domain} domain={domain} />
        ))}
      <Card>
        <div className="empty" role="status">
          <Spinner />
          <h2>{failed ? "Menunggu deployment berikutnya" : "Menunggu deployment pertama"}</h2>
          <p>
            {failed
              ? "Perbaiki penyebabnya, lalu lakukan push lagi ke branch main."
              : "Lakukan commit kedua berkas tadi, lalu push ke branch main."}{" "}
            Halaman ini memeriksa hasilnya secara otomatis.
          </p>
          <p>
            Build berjalan di GitHub. Jika tidak ada perubahan di sini setelah beberapa menit, buka
            tab Actions di repositori: penyebab build yang gagal atau ditolak tertulis di sana.
          </p>
        </div>
        {error !== null && (
          <div className="pad app-key">
            <Notice status="warn" title="Keadaan deployment belum dapat dibaca">
              {followed(error, "Mencoba lagi…")}
            </Notice>
          </div>
        )}
      </Card>
      <div className="acts new-end">
        <p className="dim">
          Anda dapat meninggalkan halaman ini dan melanjutkannya dari halaman aplikasi.
        </p>
        <Link className="btn" to={setupPath(app, 2)}>
          Kembali
        </Link>
      </div>
    </>
  );
}

/** The record can be made and checked before the first deployment. */
export function NewDomain({ domain, deployed = false }: { domain: string; deployed?: boolean }) {
  const { data: dns, error: dnsError } = useLive(getDns, null);
  const ip = useServerAddress(dns, dnsError);
  const check = useDomainCheck(domain, deployed);
  // After the deployment only a domain that still needs something is worth a card.
  const settled = check.result !== null && checkSettled(check.result, deployed);
  if (deployed && (check.result === null || settled)) return null;
  if (settled)
    return (
      <Card
        title={`Domain ${domain}`}
        text="Catatan DNS sudah benar. Sertifikat HTTPS dibuat setelah deployment pertama."
      />
    );
  return (
    <Card
      title={`Domain ${domain}`}
      text="DNS domain ini Anda atur sendiri. Buat catatan berikut agar aplikasi dapat dibuka."
    >
      <ManualRecord
        domain={domain}
        zone={zoneOf(domain, knownZones(dns))}
        ip={ip}
        deployed={deployed}
        check={check}
      />
    </Card>
  );
}

function Variables({ app, form }: { app: string; form: AppForm | null }) {
  const {
    data: env,
    error,
    reload,
  } = useLive(
    useCallback(() => getEnv(app), [app]),
    null,
  );
  const { unlocked } = useUnlock(app);
  /** Berganti setelah tersimpan: isian yang berisi nilai rahasia dibuang. */
  const [round, setRound] = useState(0);
  const saved = env?.keys.length ?? 0;
  return (
    <Card
      title="Variabel lingkungan"
      text="Opsional. Tempel isi berkas .env jika aplikasi membutuhkannya."
      footer={
        env && (
          <span>
            {saved === 0 ? (
              "Belum ada variabel tersimpan."
            ) : (
              <>
                {saved} variabel tersimpan: <code>{env.keys.join(", ")}</code>
              </>
            )}
          </span>
        )
      }
    >
      <div>
        {form !== null && needsPortVariable(form) && (
          <p className="new-port">
            Aplikasi harus menerima koneksi di <code>127.0.0.1:{form.port}</code>. Jika portnya
            dibaca dari variabel, sertakan misalnya <code>PORT={form.port}</code>.
          </p>
        )}
        {error !== null && (
          <div className="pad app-key">
            <Notice
              status="bad"
              title="Daftar variabel tidak dapat dimuat"
              action={
                <button type="button" className="btn sm" onClick={reload}>
                  Coba lagi
                </button>
              }
            >
              {error}
            </Notice>
          </div>
        )}
        {env && (
          <Paste
            key={round}
            app={app}
            keys={env.keys}
            unlocked={unlocked}
            setup
            reload={reload}
            onSaved={() => {
              setRound(round + 1);
              reload();
            }}
          />
        )}
      </div>
    </Card>
  );
}

export function Success({ app, branch = "main" }: { app: AppDetail; branch?: string }) {
  const site = siteUrl(app);
  return (
    <Card>
      <div className="empty" role="status">
        <Tick status="ok" />
        <h2>{app.name} sudah berjalan</h2>
        <p>
          Deployment pertama berhasil{app.current && `: ${versionTitle(app.current)}`}. Setiap push
          ke branch {branch} berikutnya langsung memperbarui aplikasi.
        </p>
        <p>
          {site ? (
            <>
              Jika situs belum terbuka, tunggu beberapa menit hingga DNS dan sertifikat HTTPS siap.
              Keadaannya dapat diperiksa di halaman <Link to="/domains">Domain</Link>.
            </>
          ) : (
            "Aplikasi belum memiliki domain. Tambahkan di domains pada deploy.json agar dapat dibuka dari internet."
          )}
        </p>
        <div className="acts">
          <Link className="btn go" to={`/apps/${app.name}`}>
            Buka halaman aplikasi
          </Link>
          {site && (
            <a className="btn" href={site} target="_blank" rel="noreferrer">
              <IconExternal />
              Buka situs<span className="sr-only"> (tab baru)</span>
            </a>
          )}
        </div>
      </div>
    </Card>
  );
}
