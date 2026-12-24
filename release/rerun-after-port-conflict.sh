#!/usr/bin/env bash
# Starts the failed jobs of a run again when GitHub's own machine was the reason: on some of its machines a program of
# GitHub, "outbound-proxy", holds port 443, and then Shiplite cannot be installed there
# (https://github.com/actions/runner-images/issues/15496). Used by .github/workflows/rerun.yml. If even one job failed for
# another reason, nothing is started again, so that a real failure stays visible.
#
#   rerun-after-port-conflict.sh <run id>     with --check it only says what it would do
#
# Needs gh and jq, with GH_TOKEN and GH_REPO set.
set -euo pipefail

RUN="${1:?fill in the id of the run}"
MODE="${2:-}"
MAX_ATTEMPTS=5
REASON="port 80/443 dipakai outbound-proxy"

attempt="$(gh api "repos/$GH_REPO/actions/runs/$RUN" --jq .run_attempt)"
jobs="$(gh api --paginate "repos/$GH_REPO/actions/runs/$RUN/jobs?filter=latest&per_page=100" \
  --jq '.jobs[] | select(.conclusion != "success" and .conclusion != "skipped") | "\(.id)\t\(.conclusion)\t\(.name)"')"
if [[ -z "$jobs" ]]; then echo "no job failed"; exit 0; fi

others=0
while IFS=$'\t' read -r id conclusion name; do
  # "gh api" refuses the colours in a log (seen with 2.106), and "gh run view" of older versions leaves the log empty: the
  # second is for those. Into a variable first: with "grep -q" at the end of a pipe, gh could fail because nobody reads on.
  log="$(gh run view "$RUN" --job "$id" --log || true)"
  if [[ -z "$log" ]]; then log="$(gh api "repos/$GH_REPO/actions/jobs/$id/logs" || true)"; fi
  if [[ -z "$log" ]]; then echo "the log cannot be read: $name"; fi
  if [[ "$conclusion" == "failure" && "$log" == *"$REASON"* ]]; then
    echo "port conflict on GitHub's machine: $name"
  else
    echo "another reason ($conclusion): $name"
    others=$((others + 1))
  fi
done <<< "$jobs"

if ((others > 0)); then echo "not started again: $others jobs need a look"; exit 0; fi
if ((attempt >= MAX_ATTEMPTS)); then echo "not started again: this was attempt $attempt"; exit 0; fi
if [[ "$MODE" == "--check" ]]; then echo "would start attempt $((attempt + 1))"; exit 0; fi
gh run rerun "$RUN" --failed
echo "attempt $((attempt + 1)) started"
