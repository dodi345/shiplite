import type { Session, SpaceNotifications } from "../api";

// Which notification channels the active space shows. Those of the server, Healthchecks.io and Cloudflare Access are
// matters of the server: only for managers, and only while they look at the main space.

const MAIN_SPACE = "main";

const ofServer = ({ role }: Pick<Session, "role">, space: string): boolean =>
  role === "manager" && space === MAIN_SPACE;

export const seesAccess = ofServer;

/** server = channels of the server, own = channels of the space itself. */
export function channelCards(
  session: Pick<Session, "role" | "shared">,
  space: string,
): { server: boolean; own: boolean } {
  const server = ofServer(session, space);
  return { server, own: session.shared || !server };
}

/** The main space sends through the server until someone chooses otherwise: one line instead of two empty rows. */
export const startsClosed = ({ usesServer, telegram, discord }: SpaceNotifications): boolean =>
  usesServer && telegram === "off" && discord === "off";

type Channels = Record<"telegram" | "discord", { state: string }>;

/** `connections` = the channels that are really used, thus those of the server; null = not read yet. */
export const usesServerText = (connections: Channels | null): string =>
  connections?.telegram.state === "none" && connections.discord.state === "none"
    ? "Server belum memiliki saluran, jadi peringatan ruang ini hanya tampil di panel."
    : "Ruang ini memakai saluran server.";
