import { type DnsStatus, getDoors } from "../../api";
import { asksDoors, serverAddress } from "../../lib/dns-words";
import { useSession } from "../../session";
import { useLive } from "../app/use-live";

const none = async () => null;

/** Address for a DNS record made by hand; null = not known. `error` = why the DNS state could not be read. */
export function useServerAddress(dns: DnsStatus | null, error: string | null): string | null {
  const { role } = useSession().session;
  const { data: doors } = useLive(asksDoors(role, dns, error) ? getDoors : none, null);
  return serverAddress(dns) ?? doors?.ip ?? null;
}
