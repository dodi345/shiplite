#!/usr/bin/env bash
# Takes away what GitHub's image has and a new server does not: PHP, PostgreSQL and MySQL. For the jobs in
# .github/workflows/ci.yml that install them with Shiplite. It removes packages and their data, so it only runs on GitHub Actions.
set -euo pipefail

if [[ "${GITHUB_ACTIONS:-}" != "true" ]]; then
  echo "e2e-prepare-runner.sh: only for a runner of GitHub Actions" >&2
  exit 1
fi

# First of all, because every apt-get below may start needrestart: it must not restart the programs of GitHub's machine,
# in which the job itself runs. Only apps of Shiplite are left to it.
sudo mkdir -p /etc/needrestart/conf.d
# shellcheck disable=SC2016 # Perl
echo '$nrconf{override_rc}{qr(^(?!app(-worker)?@))} = 0;' | sudo tee /etc/needrestart/conf.d/90-ci.conf

sudo apt-get update -q
# GitHub's image also has libpcre2-dev. It stays: a real server can have it too, and PHP must install beside it.
# One PHP of Ubuntu, with its service and dozens of extensions.
sudo apt-get purge -y -q 'php*' > /dev/null
# Both servers are installed but stopped; what they leave behind would count as somebody's own.
sudo DEBIAN_FRONTEND=noninteractive apt-get purge -y -q 'postgresql*' 'mysql-*' > /dev/null
sudo rm -rf /var/lib/postgresql /etc/postgresql /etc/postgresql-common /var/lib/mysql /etc/mysql
