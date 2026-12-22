export type RamPart = {
  key: string;
  label: string;
  bytes: number;
  kind: "app" | "system" | "free";
};

/** Seluruh RAM: setiap aplikasi dari yang terbesar, sisanya yang terpakai (Sistem), dan yang tersedia. */
export function ramParts(
  memory: { totalBytes: number; availableBytes: number },
  apps: { name: string; unit: { memoryBytes: number | null } | null }[],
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
            },
          ]
        : [],
    )
    .sort((a, b) => b.bytes - a.bytes);
  const inApps = parts.reduce((sum, { bytes }) => sum + bytes, 0);
  // Angka per aplikasi memuat cache berkas yang oleh Linux juga dihitung sebagai tersedia.
  const free = Math.max(0, Math.min(memory.availableBytes, memory.totalBytes - inApps));
  const system = Math.max(0, memory.totalBytes - free - inApps);
  parts.push({ key: "system", label: "Sistem", bytes: system, kind: "system" });
  parts.push({ key: "free", label: "Tersedia", bytes: free, kind: "free" });
  return parts;
}
