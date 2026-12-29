import type { ReactNode } from "react";
import type { DomainCheck } from "../../api";
import { sentence } from "../../format";
import { certificateWords, checkWords, recordName } from "../../lib/dns-words";
import { useSession } from "../../session";
import { Notice, Pill, Spinner } from "../../ui/controls";
import { CopyButton } from "../../ui/copy";
import type { useDomainCheck } from "./use-domain-check";

/** The record to make at the domain provider. `ip` null = address of this server unknown. */
function DnsRecord({
  domain,
  zone,
  ip,
}: {
  domain: string;
  zone: string | null;
  ip: string | null;
}) {
  const name = recordName(domain, zone);
  const { role } = useSession().session;
  return (
    <>
      <h3>Catatan DNS di penyedia domain Anda</h3>
      <dl className="dns-facts dns-record">
        <div>
          <dt>Jenis</dt>
          <dd>
            <code>A</code>
          </dd>
        </div>
        <div>
          <dt>Nama</dt>
          <dd>
            <code>{name}</code>
            <CopyButton what={`Nama catatan ${domain}`} value={name} />
          </dd>
        </div>
        <div>
          <dt>Nilai</dt>
          <dd>
            {ip === null ? (
              <span>Alamat IPv4 server ini</span>
            ) : (
              <>
                <code>{ip}</code>
                <CopyButton what={`Nilai catatan ${domain}`} value={ip} />
              </>
            )}
          </dd>
        </div>
      </dl>
      {zone === null && (
        <p className="dim sm-t">
          Sebagian penyedia hanya meminta bagian di depan domain yang Anda daftarkan, misalnya{" "}
          <code>toko</code> untuk toko.example.com dan <code>www</code> untuk www.example.co.id.
          Untuk domain yang Anda daftarkan itu sendiri, misalnya example.com atau example.co.id,
          isinya <code>@</code>.
        </p>
      )}
      {ip === null && role === "member" && (
        <p className="dim sm-t">
          Alamat server ini belum diketahui. Minta alamat IPv4-nya kepada pengelola server.
        </p>
      )}
      {ip === null && role === "manager" && (
        <p className="dim sm-t">
          Alamat server ini belum diketahui. Lihat alamat IPv4-nya di halaman penyedia server Anda,
          atau simpan melalui terminal:{" "}
          <code>sudo shiplite panel-deploy --ip &lt;alamat IPv4&gt;</code>
        </p>
      )}
    </>
  );
}

const Line = ({
  label,
  words: { status, label: state, text },
}: {
  label: string;
  words: ReturnType<typeof checkWords>;
}) => (
  <div>
    <dt>{label}</dt>
    <dd>
      <Pill status={status}>{state}</Pill>
      <p className="dim sm-t">{text}</p>
    </dd>
  </div>
);

/**
 * Everything about one manual domain: the record, what the check found, and the certificate. `deployed` false = the
 * app has never been deployed. `children` = more buttons beside Periksa, `note` = text below them.
 */
export function ManualRecord({
  domain,
  zone,
  ip,
  deployed,
  check: { result, error, checking, repeating, check },
  children,
  note,
}: {
  domain: string;
  zone: string | null;
  ip: string | null;
  deployed: boolean;
  check: ReturnType<typeof useDomainCheck>;
  children?: ReactNode;
  note?: ReactNode;
}) {
  return (
    <div className="dns-manual">
      <DnsRecord domain={domain} zone={zone} ip={result?.expected ?? ip} />
      <div role="status">
        {result && <CheckResult result={result} deployed={deployed} />}
        {!result && checking && <p className="dim">Memeriksa catatan DNS…</p>}
      </div>
      {error !== null && (
        <Notice status="bad" title="Domain tidak dapat diperiksa">
          {sentence(error)}
        </Notice>
      )}
      <div className="acts">
        <button
          type="button"
          className="btn"
          aria-disabled={checking}
          onClick={() => checking || check()}
        >
          {checking && <Spinner />}
          Periksa<span className="sr-only"> {domain}</span>
        </button>
        {children}
      </div>
      {repeating && (
        <p className="dim sm-t">Diperiksa otomatis setiap 15 detik selama halaman ini terbuka.</p>
      )}
      {note && <p className="dim sm-t">{note}</p>}
    </div>
  );
}

const CheckResult = ({ result, deployed }: { result: DomainCheck; deployed: boolean }) => (
  <dl className="dns-facts dns-result">
    <Line label="Status DNS" words={checkWords(result)} />
    <Line label="Sertifikat" words={certificateWords(result, deployed)} />
  </dl>
);
