import { useState } from "react";
import { Link } from "react-router";
import type { DnsStatus } from "../../api";
import { IconExternal } from "../../icons";
import {
  autoOption,
  checkWords,
  type DomainDns,
  knownZones,
  oncePerDomain,
  zoneOf,
} from "../../lib/dns-words";
import { joinWords } from "../../lib/runtime-rules";
import { Card, Pill } from "../../ui/controls";
import { ManualRecord } from "./ManualRecord";
import { useDomainCheck } from "./use-domain-check";

type Item = { domain: string; app: string };
type Line = { domain: string; apps: string[] };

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
        {oncePerDomain(items).map(({ domain, apps }, _, lines) => (
          <ManualDomain
            key={domain}
            domain={domain}
            apps={apps}
            startOpen={lines.length === 1}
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
  apps,
  startOpen,
  dns,
  ip,
  onMode,
}: Line & {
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
          <span className="dim">{joinWords(apps)}</span>
          {!open && words && <Pill status={words.status}>{words.label}</Pill>}
        </summary>
        {open && (
          <OpenDomain domain={domain} apps={apps} dns={dns} ip={ip} onMode={onMode} check={check} />
        )}
      </details>
    </li>
  );
}

function OpenDomain({
  domain,
  apps,
  dns,
  ip,
  onMode,
  check,
}: Line & {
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
      {apps.map((app) => (
        <Link key={app} className="btn" to={`/apps/${app}`}>
          {apps.length === 1 ? "Buka aplikasi" : `Buka ${app}`}
        </Link>
      ))}
      {auto.state !== "off" && (
        <button type="button" className="btn" onClick={() => onMode({ domain, mode: "auto" })}>
          Ubah ke otomatis<span className="sr-only"> {domain}</span>
        </button>
      )}
    </ManualRecord>
  );
}
