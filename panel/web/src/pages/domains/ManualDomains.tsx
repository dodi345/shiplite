import { useState } from "react";
import { Link } from "react-router";
import type { DnsStatus } from "../../api";
import { IconExternal } from "../../icons";
import { autoOption, checkWords, type DomainDns, knownZones, zoneOf } from "../../lib/dns-words";
import { Card, Pill } from "../../ui/controls";
import { ManualRecord } from "./ManualRecord";
import { useDomainCheck } from "./use-domain-check";

type Item = { domain: string; app: string };

/** Domains whose record the user makes. Only an open entry is checked; a single one starts open. */
export function ManualDomains({
  items,
  dns,
  ip,
  onMode,
}: {
  items: Item[];
  dns: DnsStatus;
  ip: string | null;
  onMode: (change: DomainDns) => void;
}) {
  return (
    <Card
      title="Domain manual"
      text="Catatan DNS domain berikut Anda buat sendiri di penyedia domain. Shiplite tidak mengubahnya."
    >
      <ul className="dns-list">
        {items.map((item) => (
          <ManualDomain
            key={item.domain}
            {...item}
            startOpen={items.length === 1}
            dns={dns}
            ip={ip}
            onMode={onMode}
          />
        ))}
      </ul>
    </Card>
  );
}

function ManualDomain({
  domain,
  app,
  startOpen,
  dns,
  ip,
  onMode,
}: Item & {
  startOpen: boolean;
  dns: DnsStatus;
  ip: string | null;
  onMode: (change: DomainDns) => void;
}) {
  const [open, setOpen] = useState(startOpen);
  // Here and not in the open part: the last result stays after the entry is closed.
  const check = useDomainCheck(domain, true, open);
  const words = check.result && checkWords(check.result);
  return (
    <li>
      <details open={open} onToggle={(event) => setOpen(event.currentTarget.open)}>
        <summary>
          <span className="n">{domain}</span>
          <span className="dim">{app}</span>
          {!open && words && <Pill status={words.status}>{words.label}</Pill>}
        </summary>
        {open && (
          <OpenDomain domain={domain} app={app} dns={dns} ip={ip} onMode={onMode} check={check} />
        )}
      </details>
    </li>
  );
}

function OpenDomain({
  domain,
  app,
  dns,
  ip,
  onMode,
  check,
}: Item & {
  dns: DnsStatus;
  ip: string | null;
  onMode: (change: DomainDns) => void;
  check: ReturnType<typeof useDomainCheck>;
}) {
  const auto = autoOption(domain, dns);
  return (
    <ManualRecord
      domain={domain}
      zone={zoneOf(domain, knownZones(dns))}
      ip={ip}
      deployed
      check={check}
      note={
        auto.state !== "ok" && (
          <>
            Mode otomatis: {auto.text}{" "}
            {auto.fix && (
              <Link to="/connections/cloudflare">
                {auto.fix === "connect" ? "Hubungkan Cloudflare" : "Buka Sambungan › Cloudflare"}
              </Link>
            )}
          </>
        )
      }
    >
      <a className="btn" href={`https://${domain}`} target="_blank" rel="noreferrer">
        <IconExternal />
        Buka situs<span className="sr-only"> {domain} (tab baru)</span>
      </a>
      <Link className="btn" to={`/apps/${app}`}>
        Buka aplikasi
      </Link>
      {auto.state !== "off" && (
        <button type="button" className="btn" onClick={() => onMode({ domain, mode: "auto" })}>
          Ubah ke otomatis<span className="sr-only"> {domain}</span>
        </button>
      )}
    </ManualRecord>
  );
}
