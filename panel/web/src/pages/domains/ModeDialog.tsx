import { setDomainMode } from "../../api";
import { ActionProblem } from "../../lib/action-problem";
import { answerLost } from "../../lib/backup-outcome";
import type { DomainDns } from "../../lib/dns-words";
import { useToast } from "../../toast";
import { FormDialog } from "../../ui/form-dialog";

const WORDS = {
  auto: {
    action: "Ubah ke otomatis",
    done: "sekarang diatur otomatis",
    next: "Pilih Sinkronkan DNS untuk membuat catatannya sekarang, atau tunggu deployment berikutnya.",
    effects: [
      "Shiplite membuat dan memperbarui catatan DNS domain ini di Cloudflare, saat Anda memilih Sinkronkan DNS dan pada setiap deployment.",
      "Satu catatan A yang sudah mengarah ke server ini diganti dengan catatan yang diatur otomatis.",
      "Catatan lain tidak diubah. Jika ada, deployment ditolak sampai Anda menghapusnya di Cloudflare.",
    ],
  },
  manual: {
    action: "Ubah ke manual",
    done: "sekarang diatur manual",
    next: "Catatan DNS yang sudah ada tidak diubah.",
    effects: [
      "Catatan DNS yang sudah ada tetap, sehingga domain ini terus berfungsi.",
      "Shiplite tidak lagi membuat, mengubah, atau menghapus catatan DNS domain ini.",
      "Jika alamat server berubah, perbarui catatannya sendiri.",
    ],
  },
};

/** Confirm a new mode. `onChanged` also runs when the answer was lost: the mode may have changed. */
export function ModeDialog({
  change: { domain, mode },
  onChanged,
  onClose,
}: {
  change: DomainDns;
  onChanged: () => void;
  onClose: () => void;
}) {
  const toast = useToast();
  const { action, done, next, effects } = WORDS[mode];
  return (
    <FormDialog
      title={`${action}: ${domain}?`}
      action={action}
      code
      run={async ({ code }) => {
        try {
          await setDomainMode({ domain, mode }, code);
        } catch (error) {
          if (!answerLost(error)) throw error;
          onChanged();
          throw new ActionProblem(
            "Jawaban server tidak diterima. Periksa mode domain ini di halaman Domain sebelum mencoba lagi.",
            { unsure: true },
          );
        }
        toast.show({ tone: "ok", title: `${domain} ${done}`, description: next });
        onChanged();
      }}
      onClose={onClose}
    >
      {() => (
        <ul className="backup-effects dns-effects">
          {effects.map((text) => (
            <li key={text}>{text}</li>
          ))}
        </ul>
      )}
    </FormDialog>
  );
}
