import { type ReactNode, useCallback, useEffect, useRef, useState } from "react";
import { Link } from "react-router";
import { type AppDetail, getDns, getEnv, saveEnv } from "../../api";
import { ago, followed, sentence } from "../../format";
import { IconExternal } from "../../icons";
import { openFailure } from "../../lib/deployments";
import { checkSettled, type DomainDns, knownZones, zoneOf } from "../../lib/dns-words";
import { type AppForm, needsPortVariable, repoFiles } from "../../lib/manifest";
import { Card, Notice, Spinner, Tick } from "../../ui/controls";
import { useUnlock } from "../../ui/dialog";
import { Explanation } from "../../ui/explanation";
import { problemText } from "../../ui/jobs";
import { siteUrl, versionTitle } from "../app/actions";
import { CERTIFICATE_WAIT, CertificateFailed, useCertificates } from "../app/certificates";
import { Paste, useChange } from "../app/Env";
import { useLive } from "../app/use-live";
import { ManualRecord } from "../domains/ManualRecord";
import { useDomainCheck } from "../domains/use-domain-check";
import { useServerAddress } from "../domains/use-server-address";
import { DatabaseSection } from "./DatabaseSection";
import { type Remember, type SetupMemory, takeOut, toSave } from "./database-setup";
import { readDraft, recentFailure, setupPath } from "./draft";

/** Langkah 3: variabel (opsional), lalu menunggu deployment pertama. `detail` diperbarui oleh halamannya. */
export function DeployStep({
  app,
  form,
  dns,
  detail,
  error,
  memory,
  remember,
}: {
  app: string;
  form: AppForm | null;
  dns: DomainDns[];
  detail: AppDetail | null;
  error: string | null;
  memory: SetupMemory;
  remember: Remember;
}) {
  if (detail?.current) return <Success app={detail} />;
  const failure = detail && openFailure(detail);
  const refused = failure ? null : recentFailure(readDraft(app), detail?.lastDeploy ?? null);
  const failed = failure !== null || refused !== null;
  return (
    <>
      {failure && <Explanation failure={failure} app={detail} served={false} />}
      {refused && (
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
            {sentence(refused.error)} ({ago(refused.at)})
          </Notice>
        </div>
      )}
      {form?.type !== "static" && (
        <>
          <DatabaseSection app={app} inspection={null} memory={memory} remember={remember} />
          <Variables app={app} form={form} memory={memory} remember={remember} />
        </>
      )}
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

function Variables({
  app,
  form,
  memory,
  remember,
}: {
  app: string;
  form: AppForm | null;
  memory: SetupMemory;
  remember: Remember;
}) {
  const {
    data: env,
    error,
    reload,
  } = useLive(
    useCallback(() => getEnv(app), [app]),
    null,
  );
  const { unlocked, ask } = useUnlock(app);
  /** Berganti setelah tersimpan: isian yang berisi nilai rahasia dibuang. */
  const [round, setRound] = useState(0);
  const saved = env?.keys.length ?? 0;
  const owned = Object.fromEntries(
    Object.entries(env?.locked ?? {}).map(([name, database]) => [name, database.name]),
  );
  // A database fills variables too.
  const working = useRef(memory.working);
  useEffect(() => {
    if (working.current && !memory.working) reload();
    working.current = memory.working;
  }, [memory.working, reload]);
  /** Lines that were made ordinary variables again. */
  const waiting = toSave(memory.values, env?.keys ?? [], owned);
  const names = Object.keys(waiting);
  const [saving, setSaving] = useState(false);
  const [problem, setProblem] = useState<ReactNode>(null);
  const change = useChange(app, reload);
  const save = async () => {
    if (saving || !(unlocked || (await ask()))) return;
    setSaving(true);
    setProblem(null);
    try {
      await change(
        { code: "", signal: new AbortController().signal },
        `${names.length} variabel tersimpan`,
        () => saveEnv(app, waiting),
      );
      remember((old) => ({ ...old, values: {} }));
    } catch (error) {
      setProblem(problemText(error));
    }
    setSaving(false);
  };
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
        {Object.keys(memory.lines).length > 0 && (
          <p className="new-port" role="status">
            Baris database tidak ikut disimpan di sini. Lihat bagian Database di atas.
          </p>
        )}
        {env && names.length > 0 && (
          <div className="pad app-key">
            <Notice
              status="warn"
              title="Belum disimpan"
              action={
                <button type="button" className="btn sm" aria-disabled={saving} onClick={save}>
                  {saving && <Spinner />}
                  Simpan
                </button>
              }
            >
              <code>{names.join(", ")}</code>
              {problem && <span className="new-line err">{problem}</span>}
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
            take={(pasted) => {
              const { memory: next, rest } = takeOut(memory, pasted, [], owned);
              remember(() => next);
              return rest;
            }}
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
  const { name, current } = app;
  const site = siteUrl(app);
  const certificates = useCertificates(name, site ? (current?.release ?? null) : null);
  const { stage } = certificates;
  const waiting = site !== null && stage === "waiting";
  const open = `Deployment pertama berhasil${current && `: ${versionTitle(current)}`}. Setiap push ke branch ${branch} berikutnya langsung memperbarui aplikasi.`;
  return (
    <Card>
      <div className="empty" role="status">
        {waiting ? <Spinner /> : <Tick status="ok" />}
        <h2>
          {waiting
            ? "Menyiapkan sertifikat HTTPS"
            : stage === "ready"
              ? "Siap dibuka"
              : `${name} sudah berjalan`}
        </h2>
        {waiting ? (
          <p>
            {name} sudah berjalan, tetapi alamatnya belum dapat dibuka. {CERTIFICATE_WAIT}
          </p>
        ) : (
          <p>{open}</p>
        )}
        {site === null && (
          <p>
            Aplikasi belum memiliki domain. Tambahkan di domains pada{" "}
            {repoFiles(name, app.repo?.separate).manifest} agar dapat dibuka dari internet.
          </p>
        )}
        {site !== null && stage === "unknown" && (
          <p>
            Jika situs belum terbuka, tunggu beberapa menit hingga DNS dan sertifikat HTTPS siap.
            Keadaannya dapat diperiksa di halaman <Link to="/domains">Domain</Link>.
          </p>
        )}
        <div className="acts">
          {site !== null && (stage === "ready" || stage === "failed" || certificates.gaveUp) && (
            <a
              className={stage === "ready" ? "btn go" : "btn"}
              href={site}
              target="_blank"
              rel="noreferrer"
            >
              <IconExternal />
              Buka situs<span className="sr-only"> (tab baru)</span>
            </a>
          )}
          <Link className={stage === "ready" ? "btn" : "btn go"} to={`/apps/${name}`}>
            Buka halaman aplikasi
          </Link>
        </div>
      </div>
      {certificates.stage === "failed" && (
        <div className="pad new-result">
          <CertificateFailed state={certificates} again={certificates.again} />
        </div>
      )}
    </Card>
  );
}
