import { type Agent, type AgentRequest, listedAppsSchema, spaceListSchema } from "./agent.js";
import type { Store } from "./store.js";

/**
 * The agent as the monitor sees it: it asks for every space, and each answer of `list` refreshes what the panel knows
 * about spaces and their apps. Without this, changes made in the terminal would stay unknown. An answer that cannot be
 * read changes nothing; the monitor reports it.
 */
export function createMonitorAgent(agent: Agent, store: Store): Agent {
  const syncSpaces = async () => {
    const question = store.ask();
    const answer = await agent.call({ op: "space-list", actor: "monitor", spaces: "*" });
    const spaces = spaceListSchema.safeParse(answer);
    if (spaces.success) store.syncSpaces(spaces.data, question);
  };
  return {
    async call<T>(request: AgentRequest): Promise<T> {
      const question = store.ask();
      const answer = await agent.call<T>({ ...request, spaces: "*" });
      if (request.op === "list") {
        const apps = listedAppsSchema.safeParse(answer);
        if (apps.success) store.syncApps("*", apps.data, question);
        // Not waited for: the monitor needs only the apps. An older engine does not know this operation.
        void syncSpaces().catch(() => {});
      }
      return answer;
    },
  };
}
