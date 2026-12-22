import type { AutoOption, DomainDns, DomainMode } from "../../lib/dns-words";
import { proposeMode } from "../../lib/dns-words";

const modeOf = (modes: DomainDns[], domain: string) =>
  modes.find((dns) => dns.domain === domain)?.mode;

/**
 * The mode shown for `domain`: what the user picked for this very domain, else what is stored for it, else the
 * proposal. `auto` null = Cloudflare is still being asked.
 */
export function chosenMode(
  domain: string,
  picked: DomainDns[],
  stored: DomainDns[],
  auto: AutoOption | null,
): DomainMode {
  if (auto === null || auto.state === "off") return "manual";
  return modeOf(picked, domain) ?? modeOf(stored, domain) ?? proposeMode(auto);
}

/** What is still known after a change of these domains that was refused halfway, or not answered. */
export const notStored = (stored: DomainDns[], requested: DomainDns[]): DomainDns[] =>
  stored.filter(({ domain }) => modeOf(requested, domain) === undefined);

/** The modes in `wanted` that are not stored yet. */
export const unsavedModes = (stored: DomainDns[], wanted: DomainDns[]): DomainDns[] =>
  wanted.filter(({ domain, mode }) => modeOf(stored, domain) !== mode);

/**
 * The stored modes after a registration whose answer was lost and a later attempt: only certain where both asked for
 * the same. The information step asks to store the others.
 */
export const dnsAfterRetry = (first: DomainDns[], latest: DomainDns[]): DomainDns[] =>
  first.filter(({ domain, mode }) => modeOf(latest, domain) === mode);
