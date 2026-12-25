export type RamPart = {
  key: string;
  label: string;
  bytes: number;
  kind: "app" | "database" | "system" | "free";
  /**
   * Colour of an app (.data-1 to .data-8) or of a database service (.data-postgres, .data-mariadb). null = neutral:
   * system, free, and the smallest of more than eight apps.
   */
  slot: number | "postgres" | "mariadb" | null;
};

/** The colours are checked to stay apart in this order, also for colour-blind people, so there is never a ninth. */
const SLOTS = 8;

const SERVICES = { postgres: "PostgreSQL", mariadb: "MariaDB" } as const;

/**
 * Seluruh RAM: setiap aplikasi dan layanan database dari yang terbesar, sisanya yang terpakai (Sistem), dan yang tersedia. `rest` = name of what
 * is used by none of these apps.
 */
export function ramParts(
  memory: { totalBytes: number; availableBytes: number },
  apps: { name: string; unit: { memoryBytes: number | null } | null }[],
  rest = "Sistem",
  services: { engine: keyof typeof SERVICES; memoryBytes?: number | null }[] = [],
): RamPart[] {
  const parts: RamPart[] = apps
    .flatMap(({ name, unit }) =>
      unit?.memoryBytes
        ? [
            {
              key: `app:${name}`,
              label: name === "panel" ? "Shiplite" : name,
              bytes: unit.memoryBytes,
              kind: "app" as const,
              slot: null as RamPart["slot"],
            },
          ]
        : [],
    )
    .sort((a, b) => b.bytes - a.bytes);
  // By name, not by size: an app keeps its colour when another one grows past it.
  const coloured = parts.slice(0, SLOTS).sort((a, b) => (a.key < b.key ? -1 : 1));
  for (const [i, part] of coloured.entries()) part.slot = i + 1;
  for (const { engine, memoryBytes } of services)
    if (memoryBytes)
      parts.push({
        key: `db:${engine}`,
        label: SERVICES[engine],
        bytes: memoryBytes,
        kind: "database",
        slot: engine,
      });
  parts.sort((a, b) => b.bytes - a.bytes);
  const inApps = parts.reduce((sum, { bytes }) => sum + bytes, 0);
  // Angka per aplikasi memuat cache berkas yang oleh Linux juga dihitung sebagai tersedia.
  const free = Math.max(0, Math.min(memory.availableBytes, memory.totalBytes - inApps));
  const system = Math.max(0, memory.totalBytes - free - inApps);
  parts.push({ key: "system", label: rest, bytes: system, kind: "system", slot: null });
  parts.push({ key: "free", label: "Tersedia", bytes: free, kind: "free", slot: null });
  return parts;
}
