import type { Cert } from "../api";
import { sentence } from "../format";
import { Pill } from "./controls";

/** Sisa masa berlaku sertifikat HTTPS. */
export function CertPill({ cert }: { cert: Cert }) {
  if (cert.error !== null || cert.daysLeft === null) return <Pill status="bad">Bermasalah</Pill>;
  if (cert.daysLeft < 0) return <Pill status="bad">Kedaluwarsa</Pill>;
  return (
    <Pill status={cert.daysLeft < 7 ? "bad" : cert.daysLeft < 14 ? "warn" : "ok"}>
      {cert.daysLeft} hari
    </Pill>
  );
}

/** Yang salah dengan sertifikatnya, dalam kata-kata dari server; kosong jika tidak ada. */
export const CertProblem = ({ cert: { error } }: { cert: Cert }) =>
  error !== null && <p className="dim sm-t">{sentence(error)}</p>;
