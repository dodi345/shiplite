// @ts-check
// Where the runtimes of apps come from (researched 2026-12-09; PHP 2026-12-23). The sha256 of every download is compared
// before it is used or started.
//
// Node (Ruling: tarball resmi nodejs.org):
//   https://nodejs.org/dist/latest-v<mayor>.x/SHASUMS256.txt memuat baris "<sha256>  node-v<versi>-linux-x64.tar.gz"
//   (dicek untuk 22 dan 24: v22.24.0, v24.24.0). Tarball diunduh dari /dist/v<versi>/ (tidak berpindah saat
//   rilis patch baru), sha256-nya dicocokkan dengan baris itu. Isi tarball: satu folder node-v<versi>-linux-x64/
//   (bin/, lib/, include/, share/), jadi diekstrak dengan --strip-components=1.
//
// PHP: packages.sury.org, by the maintainer of PHP in Debian and Ubuntu. All versions can be installed side by side and get
//   security updates through apt. ppa:ondrej/php is frozen and points to this repository.
//   - Its public key is part of Shiplite: lib/php-repository.asc, "DEB.SURY.ORG Automatic Signing Key <deb@sury.org>",
//     fingerprint 15058500A0235D97F5D10063B188E2B695BD4743, expires on 2028-02-04. It is not downloaded: the only file
//     with it has no version in its address, so its checksum would stop matching with the next upload.
//   - A new key needs a new release of Shiplite. Take it from https://packages.sury.org/debsuryorg-archive-keyring.deb
//     (dpkg-deb -x; usr/share/keyrings/debsuryorg-archive-keyring.gpg), compare the fingerprint, and write it as text with
//     gpg --armor --export. The file here is from version 2025.11.18 (sha256 of the .deb:
//     7511384559c9ddf1d5ce5f60be429ae9d4e7d01d9480d6f1b7a30c0810cf8b60).
//   - The packages themselves are checked by apt (signed Release and sha256 of every package), not by this code.
//
// Python (Ruling: 3.12 dari Ubuntu, versi lain dari PPA Canonical):
//   3.12 = python3.12 bawaan Ubuntu 24.04. Versi lain tidak ada di arsip Ubuntu noble (termasuk noble-backports);
//   PPA resmi Canonical "Python Backports for Ubuntu LTS" (launchpad.net/~canonical-python-maintainers/
//   +archive/ubuntu/python-backports) menyediakan 3.13 dan 3.14 untuk noble (best-effort sampai Juni 2029).
//   deadsnakes tidak dipakai: deskripsinya sendiri menyebut tanpa jaminan update keamanan tepat waktu.
//   Integritas paket apt dijamin apt (Release bertanda tangan + sha256 per paket), bukan oleh kode ini.

export const NODE_DIST = "https://nodejs.org/dist";

/** The only address PHP comes from; the pin in lib/php-packages.js names its host. */
export const PHP_REPOSITORY = "https://packages.sury.org/php/";

/** Python bawaan Ubuntu 24.04 (paket python3.12); tidak bisa dihapus lewat `shiplite runtime remove`. */
export const SYSTEM_PYTHON = "3.12";

/** PPA untuk Python selain SYSTEM_PYTHON (paket python3.<minor>). */
export const PYTHON_PPA = "ppa:canonical-python-maintainers/python-backports";
