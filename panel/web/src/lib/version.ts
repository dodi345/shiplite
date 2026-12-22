/** "0.4.0-rc.1" → [0, 4, 0] dan "rc.1"; null = bukan nomor versi. */
function parse(version: string): { numbers: number[]; candidate: boolean } | null {
  const match = /^v?(\d+)\.(\d+)\.(\d+)(-.+)?$/.exec(version);
  if (!match) return null;
  return { numbers: match.slice(1, 4).map(Number), candidate: match[4] !== undefined };
}

/** `latest` = rilis akhir terbaru di GitHub, jadi selalu lebih baru daripada calon rilis dengan angka yang sama. */
export function hasUpdate(version: string | null, latest: string | null): boolean {
  const [now, next] = [parse(version ?? ""), parse(latest ?? "")];
  if (!now || !next) return false;
  for (const [i, number] of next.numbers.entries())
    if (number !== now.numbers[i]) return number > (now.numbers[i] ?? 0);
  return now.candidate && !next.candidate;
}
