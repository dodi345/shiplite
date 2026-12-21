# Shiplite

Deploy banyak app ke **satu VM kecil** tanpa Docker: Caddy (HTTPS otomatis), systemd, dan satu file
`deploy.json` per repo. Build di GitHub Actions, server hanya menjalankan hasilnya. Ada panel web ringan untuk
memantau app, restart, rollback, dan peringatan.

Status: Fase 0 (belum diumumkan).

## Syarat

- Server Ubuntu 24.04 x86_64, minimal 1 GB RAM. Shiplite sendiri (Caddy + panel) memakai di bawah 100 MB saat
  diam; diuji otomatis tiap push. Yang dihitung memori terpakai, tanpa file program yang bisa dilepas kernel.
- Akses root (atau sudo) ke server, dan domain di Cloudflare.

## Pasang

Di server baru, sebagai root:

```bash
curl -fsSLO https://github.com/dodi345/shiplite/releases/latest/download/shiplite-install.sh
sudo bash shiplite-install.sh bootstrap --user <nama>
```

`<nama>` = user harian (sudo) yang dibuat bootstrap. Server yang sudah punya user dan firewall sendiri cukup
memakai `install` (lihat [engine/README.md](engine/README.md)).

## Perbarui

```bash
curl -fsSLO https://github.com/dodi345/shiplite/releases/latest/download/shiplite-install.sh
sudo bash shiplite-install.sh install
```

App yang sedang jalan tidak terganggu, dan panel dipasang ulang dengan domain yang tersimpan.

## Memasang panel

```bash
sudo shiplite register panel
sudo shiplite agent-access panel
sudo shiplite env-set panel PANEL_ORIGIN
sudo shiplite env-set panel CF_ACCESS_TEAM_DOMAIN
sudo shiplite env-set panel CF_ACCESS_AUD
sudo shiplite panel-deploy --domain <domain>
```

Nilai env dibaca dari stdin. Cloudflare Access dan membuat admin dijelaskan di [panel/README.md](panel/README.md).

## Menambah app

Tulis `deploy.json` di repo app, `sudo shiplite register <nama>`, lalu panggil workflow
`dodi345/shiplite/.github/workflows/deploy.yml@main` dari repo app (contoh: `engine/templates/caller-workflow.yml`).
Detailnya di [engine/README.md](engine/README.md).

## Dokumentasi

- [engine/README.md](engine/README.md): server, `deploy.json`, perintah, backup, DNS.
- [panel/README.md](panel/README.md): panel web.

## Lisensi

MIT, lihat [LICENSE](LICENSE).
