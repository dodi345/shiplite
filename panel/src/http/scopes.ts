import {
  appNameOf,
  MANAGERS_ONLY,
  NO_APP,
  NO_SPACE,
  type PanelApp,
  type PanelContext,
  Refused,
  type Tools,
} from "./context.js";

// Every API route names its scope here, and the scope is checked before the handler runs:
//   public   no session
//   self     the signed-in account itself; no agent call without naming the spaces
//   space    one space the user is a member of: header X-Space, or their only one
//   app      apps and jobs of all spaces of the user; an app in the path is checked here, one in the body by the handler
//   manager  matters of the server
// The agent checks the owner of every app again.

export type Scope = "public" | "self" | "space" | "app" | "manager";
export type Method = "GET" | "POST" | "PUT" | "PATCH" | "DELETE";
export type Handler = (c: PanelContext) => Response | Promise<Response>;

const NAME_SPACE = "Pilih ruang terlebih dahulu.";
/**
 * The only app routes that a manager may call for an app in a space they are not in: moving it out of a frozen space.
 * The handler checks that the space is frozen, and so does the agent.
 */
const OPEN_TO_MANAGERS = new Set(["POST /api/apps/:name/move", "GET /api/apps/:name/move-plan"]);

/** A manager without any space may start jobs of the server, so this route of scope "space" lets them follow those. */
const OPEN_WITHOUT_SPACE = "GET /api/jobs";

type Registry = { scopes: Map<string, Scope>; tools: Tools };
const registries = new WeakMap<PanelApp, Registry>();

function registryOf(app: PanelApp): Registry {
  const registry = registries.get(app);
  if (registry === undefined) throw new Error("initScopes must be called before the first route");
  return registry;
}

/** Call once, before the first route. */
export function initScopes(app: PanelApp, tools: Tools): void {
  registries.set(app, { scopes: new Map(), tools });
}

/** "GET /api/session" → its scope. */
export const scopesOf = (app: PanelApp): ReadonlyMap<string, Scope> => registryOf(app).scopes;

/** API routes added without `route`. */
export function unscopedRoutes(app: PanelApp): string[] {
  const { scopes } = registryOf(app);
  return app.routes
    .filter(
      ({ method, path }) => path.startsWith("/api") && !(method === "ALL" && path === "/api/*"),
    )
    .map(({ method, path }) => `${method} ${path}`)
    .filter((name) => !scopes.has(name));
}

/** The space of a request with scope "space". */
function chooseSpace(c: PanelContext): string {
  const own = c.get("spaces");
  const wanted = c.req.header("x-space");
  if (wanted !== undefined) {
    if (!own.includes(wanted)) throw new Refused(404, NO_SPACE);
    return wanted;
  }
  if (own.length > 1) throw new Refused(400, NAME_SPACE);
  const [only] = own;
  if (only === undefined) throw new Refused(404, NO_SPACE);
  return only;
}

/** The only way to add an API route. */
export function route(
  app: PanelApp,
  scope: Scope,
  method: Method,
  path: string,
  handler: Handler,
): void {
  const { scopes, tools } = registryOf(app);
  const id = `${method} ${path}`;
  scopes.set(id, scope);

  const check = async (c: PanelContext): Promise<void> => {
    if (scope === "manager" && c.get("role") !== "manager") throw new Refused(403, MANAGERS_ONLY);
    if (scope === "space") {
      const nowhere = c.get("spaces").length === 0 && c.req.header("x-space") === undefined;
      if (id === OPEN_WITHOUT_SPACE && nowhere && c.get("role") === "manager") {
        // From here on a request about the server, which is about no space.
        c.set("scope", "manager");
        return;
      }
      const space = chooseSpace(c);
      c.set("space", space);
      c.set("auditSpace", space);
    }
    if (scope !== "app") return;
    // An invalid name is refused by the handler, with its own message.
    const name = appNameOf(c.req.param("name"));
    if (name === null || (await tools.reachApp(c, name))) return;
    if (!OPEN_TO_MANAGERS.has(id) || !tools.reachAsManager(c, name)) throw new Refused(404, NO_APP);
  };

  app.on(method, path, async (c) => {
    c.set("scope", scope);
    if (scope !== "public") {
      if (c.get("user") === undefined) return c.json({ error: "Anda belum masuk." }, 401);
      await check(c);
    }
    return handler(c);
  });
}
