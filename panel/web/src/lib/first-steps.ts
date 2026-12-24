import type { Connections, FirstStep } from "../api";

// First steps on the Aplikasi page while it is empty. The state comes from the server; only the choice to skip is stored.

type StepState = "todo" | "done" | "attention" | "skipped";
export type StepView = {
  id: FirstStep | "app";
  title: string;
  text: string;
  to: string;
  state: StepState;
};

type Linked = Pick<Connections["storage"], "lastTest"> & { state: string };

function stateOf({ state, lastTest }: Linked): StepState {
  if (state === "none") return "todo";
  return state === "ok" && lastTest?.ok !== false ? "done" : "attention";
}

/** One working channel is enough. */
function anyOf(rows: Linked[]): StepState {
  const states = rows.map(stateOf);
  return (["done", "attention"] as const).find((state) => states.includes(state)) ?? "todo";
}

export function firstSteps(connections: Connections): StepView[] {
  const { github, cloudflare, storage, telegram, discord, steps } = connections;
  const list: (Omit<StepView, "id"> & { id: FirstStep })[] = [
    {
      id: "github",
      title: "Hubungkan GitHub",
      text: "Secret dan berkas deployment diisi otomatis di repositori Anda.",
      to: "/connections/github",
      // "ok" means GitHub has just answered, so an old failed test no longer counts.
      state: stateOf({ state: github.state, lastTest: null }),
    },
    {
      id: "domain",
      title: "Atur domain",
      text: "Dengan Cloudflare, catatan DNS setiap domain dibuat otomatis.",
      to: "/connections/cloudflare",
      state: stateOf(cloudflare),
    },
    {
      id: "backup",
      title: "Aktifkan cadangan",
      text: "Salinan data aplikasi dan database dikirim setiap hari ke penyimpanan Anda.",
      to: "/connections/storage",
      state: stateOf(storage),
    },
    {
      id: "notifications",
      title: "Atur notifikasi",
      text: "Peringatan dikirim ke Discord atau Telegram.",
      to: "/connections/notifications",
      state: anyOf([discord, telegram]),
    },
  ];
  return [
    ...list.map((step) =>
      step.state === "todo" && steps.skipped.includes(step.id)
        ? { ...step, state: "skipped" as const }
        : step,
    ),
    {
      id: "app",
      title: "Tambahkan aplikasi pertama",
      text: "Dapat dilakukan sekarang; langkah lain dapat menyusul.",
      to: "/apps/new",
      state: "todo",
    },
  ];
}
