import { Link } from "react-router";
import type { AutoOption, DomainMode } from "../../lib/dns-words";

const ManualWords = ({ ip }: { ip: string | null }) => (
  <>
    Anda membuat catatan A yang mengarah ke{" "}
    {ip === null ? "alamat IPv4 server ini" : <code>{ip}</code>} di penyedia domain Anda. Rincian
    dan pemeriksaannya tersedia di langkah terakhir.
  </>
);

/** Below the choices of several domains. */
export const ManualNote = ({ ip }: { ip: string | null }) => (
  <p className="new-note">
    Manual: <ManualWords ip={ip} />
  </p>
);

/** Who makes the DNS record of the new domain. `option` null = Cloudflare is still being asked. */
export function DomainModeChoice({
  domain,
  several = false,
  option,
  mode,
  ip,
  onChange,
}: {
  domain: string;
  /** One of several: its name is shown, and what manual means is told once below all of them. */
  several?: boolean;
  option: AutoOption | null;
  mode: DomainMode;
  ip: string | null;
  onChange: (mode: DomainMode) => void;
}) {
  if (option === null)
    return (
      <p className="new-note" role="status">
        Memeriksa Cloudflare…
      </p>
    );
  return (
    <fieldset className="app-choice dns-mode">
      <legend>Catatan DNS{several && ` ${domain}`}</legend>
      <label className="c">
        <input
          type="radio"
          name={`dns ${domain}`}
          checked={mode === "auto"}
          disabled={option.state === "off"}
          onChange={() => onChange("auto")}
        />
        <span>
          Otomatis melalui Cloudflare
          <small>
            {option.text}
            {option.fix && (
              <>
                {" "}
                <Link to="/connections/cloudflare" target="_blank">
                  {option.fix === "connect"
                    ? "Hubungkan Cloudflare"
                    : "Buka Sambungan › Cloudflare"}
                  <span className="sr-only"> (tab baru)</span>
                </Link>
              </>
            )}
          </small>
        </span>
      </label>
      <label className="c">
        <input
          type="radio"
          name={`dns ${domain}`}
          checked={mode === "manual"}
          onChange={() => onChange("manual")}
        />
        <span>
          Manual
          {!several && (
            <small>
              <ManualWords ip={ip} />
            </small>
          )}
        </span>
      </label>
    </fieldset>
  );
}
