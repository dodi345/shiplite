#!/usr/bin/env bash
# Penyimpanan S3 sungguhan untuk uji cadangan di CI: MinIO di loopback, dengan HTTPS dari CA lokal Caddy (alamat
# penyimpanan di Shiplite wajib https://). Dipakai job apps-test dan spaces-test di .github/workflows/ci.yml, sesudah
# Shiplite terpasang.
#
#   sudo bash release/e2e-s3.sh start <program minio> <berkas env>   nyalakan, buat bucket, tulis alamat dan kuncinya
#   sudo bash release/e2e-s3.sh start <program minio> <berkas env> <nama> <port>
#                                                                    one more, with its own server, bucket and key, for
#                                                                    one space; <port> on 127.0.0.1 must be free
#   sudo bash release/e2e-s3.sh stop                                 cabut semuanya, termasuk pengaturan cadangan uji
#
# CA itu hanya dipercaya unit yang menghubungi penyimpanan (agent admin, pekerjaan, cadangan malam), lewat drop-in
# systemd; server pengguna tidak memilikinya. Jangan dijalankan di server sungguhan.
set -euo pipefail

PORT=9443
REGION="ci-uji-1" # bukan "auto": MinIO menolak tanda tangan dengan region lain, jadi region ikut teruji
CA_SOURCE="/var/lib/caddy/.local/share/caddy/pki/authorities/local/root.crt"
CA="/usr/local/share/ci-s3-ca.crt"
DROP_INS=(shiplite-admin@.service shiplite-job-.service shiplite-backup.service)

die() {
  printf '::error::penyimpanan S3 uji: %s\n' "$*" >&2
  exit 1
}

# Everything of one storage server. Argument: its name; empty = the only one.
name_storage() {
  local suffix="${1:+-$1}"
  SERVICE="ci-s3$suffix"
  HOST="s3$suffix.example.test"
  BUCKET="uji-cadangan$suffix"
  DIR="/var/lib/$SERVICE"
  SITE="/etc/caddy/sites/_$SERVICE.caddy"
  UNIT="/etc/systemd/system/$SERVICE.service"
  ACCESS_LOG="/var/log/caddy/$SERVICE.log"
}

start() {
  local program="$1" env_file="$2" backend="${4:-9000}" access secret unit i code=""
  name_storage "${3:-}"
  if [[ ! -x "$program" ]]; then die "program tidak bisa dijalankan: $program"; fi
  if [[ -e /etc/shiplite/backup.json ]]; then die "cadangan sudah diatur di server ini"; fi
  access="CI$(head -c 9 /dev/urandom | od -An -tx1 | tr -d ' \n')"
  secret="$(head -c 24 /dev/urandom | od -An -tx1 | tr -d ' \n')"

  install -d -m 700 "$DIR" "$DIR/data"
  install -m 755 "$program" "$DIR/minio"
  (
    umask 077
    printf 'MINIO_ROOT_USER=%s\nMINIO_ROOT_PASSWORD=%s\nMINIO_SITE_REGION=%s\nMINIO_BROWSER=off\n' \
      "$access" "$secret" "$REGION" > "$DIR/env"
  )
  cat > "$UNIT" <<UNIT
[Unit]
Description=Penyimpanan S3 uji (MinIO)

[Service]
Environment=HOME=$DIR
EnvironmentFile=$DIR/env
ExecStart=$DIR/minio server --address 127.0.0.1:$backend $DIR/data
UNIT

  if ! grep -qF " $HOST" /etc/hosts; then printf '127.0.0.1 %s\n' "$HOST" >> /etc/hosts; fi
  # Catatan akses dipakai uji untuk membuktikan bahwa kepala berkas benar-benar diambil sebagian (206).
  cat > "$SITE" <<SITE
https://$HOST:$PORT {
	bind 127.0.0.1
	tls internal
	log {
		output file $ACCESS_LOG
		format json
	}
	reverse_proxy 127.0.0.1:$backend
}
SITE
  chmod 644 "$SITE"
  for unit in "${DROP_INS[@]}"; do
    install -d -m 755 "/etc/systemd/system/$unit.d"
    printf '[Service]\nEnvironment=NODE_EXTRA_CA_CERTS=%s\n' "$CA" > "/etc/systemd/system/$unit.d/ci-s3.conf"
  done
  systemctl daemon-reload
  systemctl start "$SERVICE"
  systemctl reload caddy

  for ((i = 0; i < 60; i++)); do
    if [[ -s "$CA_SOURCE" ]]; then
      install -m 644 "$CA_SOURCE" "$CA"
      # Tanpa tanda tangan jawabannya 403: TLS, Caddy, dan server S3 sudah tersambung.
      code="$(curl -s --max-time 5 --cacert "$CA" -o /dev/null -w '%{http_code}' "https://$HOST:$PORT/$BUCKET")" || true
      if [[ "$code" == "403" ]]; then break; fi
    fi
    sleep 1
  done
  if [[ "$code" != "403" ]]; then
    journalctl -u "$SERVICE" --no-pager -n 30 >&2 || true
    die "https://$HOST:$PORT menjawab \"$code\" tanpa tanda tangan, seharusnya 403"
  fi

  # Bucket dibuat dengan klien S3 milik Shiplite sendiri.
  S3_ACCESS_KEY="$access" S3_SECRET_KEY="$secret" NODE_EXTRA_CA_CERTS="$CA" node --input-type=module -e '
    const { createS3 } = await import("/usr/local/lib/shiplite/lib/s3.js");
    const [endpoint, bucket, region] = process.argv.slice(1);
    const { S3_ACCESS_KEY: accessKeyId, S3_SECRET_KEY: secretAccessKey } = process.env;
    await createS3({ endpoint, bucket, region, accessKeyId, secretAccessKey }).createBucket();
  ' "https://$HOST:$PORT" "$BUCKET" "$REGION" || die "bucket $BUCKET tidak bisa dibuat"

  # Pemilik berkas env = user yang menjalankan sudo, supaya e2e-apps.sh bisa membacanya.
  (
    umask 077
    printf 'S3_ENDPOINT=%s\nS3_BUCKET=%s\nS3_REGION=%s\nS3_ACCESS_KEY=%s\nS3_SECRET_KEY=%s\nS3_ACCESS_LOG=%s\n' \
      "https://$HOST:$PORT" "$BUCKET" "$REGION" "$access" "$secret" "$ACCESS_LOG" > "$env_file"
  )
  chown "${SUDO_UID:-0}:${SUDO_GID:-0}" "$env_file"
  printf '✓ MinIO di https://%s:%s, bucket %s, region %s\n' "$HOST" "$PORT" "$BUCKET" "$REGION"
}

stop() {
  local unit file
  for file in /etc/systemd/system/ci-s3*.service; do
    if [[ ! -e "$file" ]]; then continue; fi
    unit="$(basename "$file" .service)"
    unit="${unit#ci-s3}"
    name_storage "${unit#-}"
    systemctl stop "$SERVICE" 2> /dev/null || true
    rm -f -- "$SITE" "$UNIT"
    rm -rf -- "$DIR"
    # Dikosongkan, bukan dihapus: Caddy tetap memegang berkas ini, jadi `start` berikutnya akan menulis ke berkas terhapus.
    if [[ -e "$ACCESS_LOG" ]]; then truncate -s 0 "$ACCESS_LOG"; fi
  done
  rm -f -- "$CA" /etc/shiplite/backup.json
  for unit in "${DROP_INS[@]}"; do
    rm -f -- "/etc/systemd/system/$unit.d/ci-s3.conf"
    rmdir --ignore-fail-on-non-empty "/etc/systemd/system/$unit.d"
  done
  systemctl daemon-reload
  systemctl reload caddy
  printf '✓ penyimpanan S3 uji dicabut\n'
}

if [[ "$EUID" -ne 0 ]]; then die "jalankan sebagai root"; fi
case "${1:-}" in
  start)
    if [[ $# -ne 3 && $# -ne 5 ]]; then die "pemakaian: start <program minio> <berkas env> [<nama> <port>]"; fi
    start "${@:2}" ;;
  stop) stop ;;
  *) die "pemakaian: start <program minio> <berkas env> [<nama> <port>] | stop" ;;
esac
