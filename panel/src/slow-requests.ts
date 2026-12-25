import type { Server } from "node:http";
import { UPLOAD_PATH } from "./http/databases.js";

/** What Node allows by itself. */
const BODY_MS = 5 * 60_000;

/**
 * Cuts off a request whose body has not come in after five minutes. Node has one `requestTimeout` for the whole server,
 * and that one is long because of SQL files; every other route keeps the usual time. An answer may take longer.
 */
export function limitSlowBodies(server: Pick<Server, "on">, ms = BODY_MS): void {
  server.on("request", (request) => {
    if (request.complete || UPLOAD_PATH.test((request.url ?? "").split("?")[0] ?? "")) return;
    const timer = setTimeout(() => {
      if (!request.complete) request.destroy();
    }, ms);
    timer.unref();
    request.once("close", () => clearTimeout(timer));
  });
}
