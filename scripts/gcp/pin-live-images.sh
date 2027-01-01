#!/usr/bin/env bash
# Tags every image a Cloud Run service or job uses with keep-<name>, so the
# Artifact Registry cleanup policy (KEEP tag prefix "keep-") cannot delete it.
# The tag moves when the consumer moves to another image. Run it after every
# deploy or rollback, and before cleanup_policy_dry_run is turned off.
#
#   scripts/gcp/pin-live-images.sh --project P [--account A] [--dry-run]
#
# Exits non-zero if any lookup or tag fails: do not enforce the policy then.
set -euo pipefail

die() { echo "pin-live-images: $*" >&2; exit 1; }

project="" account="" dry_run=0
while [ $# -gt 0 ]; do
  case "$1" in
    --project) project="${2:?}"; shift 2 ;;
    --account) account="${2:?}"; shift 2 ;;
    --dry-run) dry_run=1; shift ;;
    *) die "unknown argument $1" ;;
  esac
done
[ -n "$project" ] || die "usage: pin-live-images.sh --project P [--dry-run]"

g() {
  gcloud "$@" --project="$project" --billing-project="$project" ${account:+--account="$account"}
}

# gcr.io names are served by Artifact Registry under another host and path.
ar_name() {
  case "$1" in
    gcr.io/*) h=us; rest="${1#gcr.io/}" ;;
    us.gcr.io/*) h=us; rest="${1#us.gcr.io/}" ;;
    eu.gcr.io/*) h=europe; rest="${1#eu.gcr.io/}" ;;
    asia.gcr.io/*) h=asia; rest="${1#asia.gcr.io/}" ;;
    *) printf '%s' "$1"; return ;;
  esac
  repo="${1%%/*}"
  printf '%s-docker.pkg.dev/%s/%s/%s' "$h" "${rest%%/*}" "$repo" "${rest#*/}"
}

# Prints "<slot> <image>" for each container of one resource document.
images_of() {
  jq -r --arg slot "$1" '
    [.status.imageDigest? // empty] as $resolved
    | (if ($resolved | length) > 0 and ([.spec.containers[]?] | length) == 1
       then $resolved
       else [.. | objects | .containers? // empty | .[] | .image] end)
    | to_entries[] | "\($slot)\(if .key > 0 then "-c\(.key)" else "" end) \(.value)"'
}

services="$(g run services list --platform=managed --format=json)" || die "cannot list Cloud Run services"
jobs="$(g run jobs list --format=json)" || die "cannot list Cloud Run jobs"

refs="$(printf '%s' "$jobs" | jq -c '.[]' | while read -r job; do
  name="$(printf '%s' "$job" | jq -r '.metadata.name')"
  printf '%s' "$job" | images_of "$name"
done)" || die "cannot read job images"

# Serving and tagged revisions are what run now; the template is what runs next.
targets="$(printf '%s' "$services" | jq -r '.[]
  | .metadata.name as $n | .metadata.labels["cloud.googleapis.com/location"] as $r
  | [.status.traffic[]?.revisionName // empty] | unique | to_entries[]
  | "\($n)\(if .key > 0 then "-r\(.key)" else "" end) \(.value) \($r)"')" || die "cannot read service traffic"
while read -r slot rev region; do
  [ -n "$slot" ] || continue
  doc="$(g run revisions describe "$rev" --region="$region" --format=json </dev/null)" || die "cannot describe revision $rev"
  refs="$refs
$(printf '%s' "$doc" | images_of "$slot")" || die "cannot read revision $rev"
done <<EOF
$targets
EOF
refs="$refs
$(printf '%s' "$services" | jq -c '.[]' | while read -r svc; do
  name="$(printf '%s' "$svc" | jq -r '.metadata.name')"
  printf '%s' "$svc" | jq -c '.spec.template' | images_of "$name-next"
done)" || die "cannot read service templates"

while read -r slot image; do
  [ -n "$slot" ] || continue
  case "$image" in
    *-docker.pkg.dev/"$project"/* | *gcr.io/"$project"/*) ;;
    *) echo "pin-live-images: skipping $slot, image is outside this project: $image"; continue ;;
  esac
  case "$image" in
    *@sha256:*) base="${image%@*}"; src="$(ar_name "$base")@${image#*@}" ;;
    *:*) base="${image%:*}"; src="$(ar_name "$base"):${image##*:}" ;;
    *) base="$image"; src="$(ar_name "$base"):latest" ;;
  esac
  dest="$(ar_name "$base"):keep-$slot"
  if [ "$dry_run" = 1 ]; then
    echo "pin-live-images: would tag $src as keep-$slot"
  else
    g artifacts docker tags add "$src" "$dest" </dev/null || die "could not tag $src"
  fi
done <<EOF
$refs
EOF
