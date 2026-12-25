#!/usr/bin/env bash
# Deployment resilience: release state metadata, a narrow host deployment lock, storage preflight,
# safe recovery of a verified FAILED partial release, and metadata-based release retention.
#
# Designed to be piped over SSH from the runner's checkout of the exact release SHA
# (`ssh host bash -s -- <command> <args> < release-maintenance.sh`) so it works on the very first
# deployment that introduces it. It therefore never reads stdin. It uses no process substitution
# (the Hostinger shell has no /dev/fd) and only portable coreutils.
#
# Release state file: <releases>/<sha>/.a3-release-state (key=value, written atomically)
#   state=in_progress|success|failed   target_sha=<sha>   run_id=   run_attempt=
#   created_at=   updated_at=   completed_epoch=   previous_sha=   source=
# A release is "successful" ONLY if this file says state=success. Directory mtime is never used.
#
# Commands (all take the app root first):
#   state-write <app_root> <sha> <in_progress|success|failed> [key=value ...]
#   mark-success <app_root> <sha> [key=value ...]   (only if <sha> is the active release)
#   mark-failed  <app_root> <sha>                    (in_progress -> failed; never the active release)
#   state-get   <app_root> <sha> <key>
#   classify    <app_root> <sha>            -> success|in_progress|failed|unknown
#   lock-acquire|lock-release|lock-status <app_root> <owner>
#   storage-preflight <app_root> [--min-free-mb N] [--min-free-inodes N]
#   recover-partial <app_root> <sha> <lock_owner>
#   retain <app_root> <keep> [--apply --verified-sha <sha> --lock-owner <owner>]
set -euo pipefail

die() { echo "$1" >&2; exit "${2:-1}"; }
now_iso() { date -u +%Y-%m-%dT%H:%M:%SZ; }
sha_ok() { [[ "$1" =~ ^[0-9a-f]{40}$ ]]; }
value_ok() { [[ "$1" =~ ^[A-Za-z0-9_.:/@-]*$ ]]; }

cmd="${1:-}"
app_root="${2:-}"
[ -n "$cmd" ] && [ -n "$app_root" ] || die "usage: release-maintenance.sh <command> <app_root> ..." 2
[ -d "$app_root" ] || die "MAINTENANCE_FAIL: app root does not exist: $app_root"
app_root="$(cd "$app_root" && pwd -P)"
releases_root="$app_root/releases"
current_link="$app_root/current"
lock_dir="$app_root/.deploy.lock"

state_file() { echo "$releases_root/$1/.a3-release-state"; }

state_get() {
  local f
  f="$(state_file "$1")"
  [ -f "$f" ] && [ ! -L "$f" ] || return 0
  grep -E "^$2=" "$f" 2>/dev/null | head -n 1 | cut -d= -f2- || true
}

# success|in_progress|failed|unknown. Anything malformed, symlinked or mismatched is "unknown".
classify() {
  local sha="$1" f st
  f="$(state_file "$sha")"
  if [ ! -f "$f" ] || [ -L "$f" ]; then echo unknown; return 0; fi
  [ "$(state_get "$sha" target_sha)" = "$sha" ] || { echo unknown; return 0; }
  st="$(state_get "$sha" state)"
  case "$st" in
    success)
      [[ "$(state_get "$sha" completed_epoch)" =~ ^[0-9]+$ ]] && echo success || echo unknown ;;
    in_progress|failed) echo "$st" ;;
    *) echo unknown ;;
  esac
}

active_sha() {
  [ -L "$current_link" ] || return 0
  local t
  t="$(readlink -f "$current_link" 2>/dev/null || true)"
  case "$t" in "$releases_root"/*) basename "$t" ;; esac
}

# Releases that must never be removed: active, the release that was active before it (the
# rollback target recorded at deploy time), and any release a symlink points at.
protected_list() {
  local a p l t
  a="$(active_sha)"
  [ -n "$a" ] && echo "$a"
  if [ -n "$a" ]; then
    p="$(state_get "$a" previous_sha)"
    if [ -n "$p" ] && sha_ok "$p"; then echo "$p"; fi
  fi
  for l in $(find "$app_root" -maxdepth 2 -type l 2>/dev/null) $(find "$releases_root" -maxdepth 1 -type l 2>/dev/null); do
    t="$(readlink -f "$l" 2>/dev/null || true)"
    case "$t" in "$releases_root"/*) basename "$t" ;; esac
  done
}

in_list() { # in_list <needle> <newline-separated haystack>
  local x
  for x in $2; do [ "$x" = "$1" ] && return 0; done
  return 1
}

dir_files() { find "$1" 2>/dev/null | wc -l | tr -d ' '; }
dir_kb() { du -sk "$1" 2>/dev/null | cut -f1; }

lock_owner_ok() { [ -f "$lock_dir/owner" ] && [ "$(cat "$lock_dir/owner" 2>/dev/null)" = "$1" ]; }

write_state() { # write_state <sha> <state> [key=value ...]
  local sha="${1:-}" st="${2:-}" f created extra kv key val tmp override=""
  sha_ok "$sha" || die "STATE_FAIL: not a 40-hex sha"
  case "$st" in in_progress|success|failed) ;; *) die "STATE_FAIL: invalid state '$st'" ;; esac
  [ -d "$releases_root/$sha" ] && [ ! -L "$releases_root/$sha" ] || die "STATE_FAIL: release directory missing: $sha"
  shift 2
  f="$(state_file "$sha")"
  created="$(state_get "$sha" created_at)"; [ -n "$created" ] || created="$(now_iso)"
  extra=""
  for kv in "$@"; do
    key="${kv%%=*}"; val="${kv#*=}"
    [[ "$key" =~ ^[a-z_]+$ ]] && value_ok "$val" || die "STATE_FAIL: invalid key/value"
    if [ "$key" = completed_epoch ]; then
      [[ "$val" =~ ^[0-9]+$ ]] || die "STATE_FAIL: completed_epoch must be numeric"
      override="$val"; continue
    fi
    case "$key" in state|target_sha|created_at|updated_at) die "STATE_FAIL: reserved key $key" ;; esac
    extra="$extra$key=$val"$'\n'
  done
  # completed_epoch may only be supplied for evidence-based legacy classification (real run time).
  if [ -n "$override" ]; then
    case "$extra" in *"source=legacy-evidence"*) ;; *) die "STATE_FAIL: completed_epoch override requires source=legacy-evidence" ;; esac
  fi
  # Preserve attempt identity / rollback target recorded earlier unless explicitly overridden.
  for key in previous_sha run_id run_attempt source; do
    case "$extra" in *"$key="*) continue ;; esac
    val="$(state_get "$sha" "$key")"
    [ -n "$val" ] && extra="$extra$key=$val"$'\n'
  done
  tmp="$f.tmp.$$"
  {
    echo "state=$st"
    echo "target_sha=$sha"
    echo "created_at=$created"
    echo "updated_at=$(now_iso)"
    [ "$st" = in_progress ] || echo "completed_epoch=${override:-$(date +%s)}"
    printf '%s' "$extra"
  } > "$tmp"
  mv -f "$tmp" "$f"
  echo "RELEASE_STATE=$st"
}

case "$cmd" in
  state-write)
    shift 2
    write_state "$@"
    ;;

  state-get)
    sha_ok "${3:-}" || die "not a 40-hex sha"
    state_get "$3" "${4:-}"
    ;;

  classify)
    sha_ok "${3:-}" || die "not a 40-hex sha"
    classify "$3"
    ;;

  mark-success)
    # Success is only ever recorded for the release that is actually active right now.
    sha="${3:-}"; sha_ok "$sha" || die "not a 40-hex sha"
    [ "$(active_sha)" = "$sha" ] || die "MARK_SUCCESS_FAIL: $sha is not the active release; not recording success"
    shift 3
    write_state "$sha" success "$@"
    ;;

  mark-failed)
    # Used by the failure path. Never touches the active release, and only moves in_progress -> failed.
    sha="${3:-}"; sha_ok "$sha" || die "not a 40-hex sha"
    if [ ! -d "$releases_root/$sha" ]; then echo "MARK_FAILED=SKIPPED_NO_RELEASE"; exit 0; fi
    if [ "$(active_sha)" = "$sha" ]; then echo "MARK_FAILED=SKIPPED_RELEASE_IS_ACTIVE"; exit 0; fi
    if [ "$(classify "$sha")" != in_progress ]; then echo "MARK_FAILED=SKIPPED_NOT_IN_PROGRESS"; exit 0; fi
    shift 3
    write_state "$sha" failed "$@"
    ;;

  lock-acquire)
    owner="${3:-}"; value_ok "$owner" && [ -n "$owner" ] || die "LOCK_FAIL: invalid owner"
    if mkdir "$lock_dir" 2>/dev/null; then
      echo "$owner" > "$lock_dir/owner"
      date +%s > "$lock_dir/acquired_epoch"
      echo "DEPLOY_LOCK=ACQUIRED"
      exit 0
    fi
    held_by="$(cat "$lock_dir/owner" 2>/dev/null || echo unknown)"
    since="$(cat "$lock_dir/acquired_epoch" 2>/dev/null || echo 0)"
    age=$(( $(date +%s) - since ))
    echo "DEPLOY_LOCK=HELD owner=$held_by age_seconds=$age"
    # Stale locks are never removed automatically: a dead runner and a slow one look identical.
    [ "$age" -gt 10800 ] && echo "DEPLOY_LOCK_NOTE=held for over 3h; if no deployment is running, remove $lock_dir manually after review"
    exit 1
    ;;

  lock-release)
    owner="${3:-}"
    if [ ! -d "$lock_dir" ]; then echo "DEPLOY_LOCK=NOT_HELD"; exit 0; fi
    if ! lock_owner_ok "$owner"; then echo "DEPLOY_LOCK=NOT_OWNER (left untouched)"; exit 0; fi
    rm -f "$lock_dir/owner" "$lock_dir/acquired_epoch"
    rmdir "$lock_dir"
    echo "DEPLOY_LOCK=RELEASED"
    ;;

  lock-status)
    if [ -d "$lock_dir" ]; then echo "DEPLOY_LOCK=HELD owner=$(cat "$lock_dir/owner" 2>/dev/null || echo unknown)"; else echo "DEPLOY_LOCK=FREE"; fi
    ;;

  storage-preflight)
    shift 2
    min_free_mb=512; min_free_inodes=0
    while [ "$#" -gt 0 ]; do
      case "$1" in
        --min-free-mb) min_free_mb="$2"; shift 2 ;;
        --min-free-inodes) min_free_inodes="$2"; shift 2 ;;
        *) die "usage error: $1" 2 ;;
      esac
    done
    free_kb="$(df -Pk "$app_root" 2>/dev/null | awk 'NR==2{print $4}')"
    if [[ "$free_kb" =~ ^[0-9]+$ ]]; then free_mb=$((free_kb / 1024)); else free_mb=UNKNOWN; fi
    free_inodes="$(df -Pi "$app_root" 2>/dev/null | awk 'NR==2{print $4}')"
    [[ "$free_inodes" =~ ^[0-9]+$ ]] || free_inodes=UNKNOWN
    release_count=0; partial=0
    if [ -d "$releases_root" ]; then
      for d in $(ls -1A "$releases_root" 2>/dev/null); do
        [ -d "$releases_root/$d" ] && [ ! -L "$releases_root/$d" ] || continue
        release_count=$((release_count + 1))
        case "$(classify "$d" 2>/dev/null || echo unknown)" in in_progress|failed) partial=$((partial + 1)) ;; esac
      done
    fi
    # Account quota is a hosting-panel concept; `df` reflects the physical filesystem, not it.
    quota_status=UNKNOWN
    if command -v quota >/dev/null 2>&1; then
      q="$(quota -s 2>/dev/null | head -n 4 || true)"
      [ -n "$q" ] && quota_status=REPORTED_NOT_ENFORCED_BY_THIS_CHECK
    fi
    # Estimate the next release from the ACTIVE release (a measured example, not a guess at a quota).
    est_files=UNKNOWN; est_mb=UNKNOWN
    a="$(active_sha)"
    if [ -n "$a" ] && [ -d "$releases_root/$a" ]; then
      est_files="$(dir_files "$releases_root/$a")"; est_mb=$(( $(dir_kb "$releases_root/$a") / 1024 + 1 ))
    fi
    echo "STORAGE_FS_FREE_MB=$free_mb"
    echo "STORAGE_FS_FREE_INODES=$free_inodes"
    echo "ACCOUNT_QUOTA_STATUS=$quota_status"
    echo "RELEASE_COUNT_BEFORE=$release_count"
    echo "PARTIAL_RELEASES_PRESENT=$partial"
    echo "ESTIMATED_RELEASE_FILES=$est_files"
    echo "ESTIMATED_RELEASE_MB=$est_mb"
    verdict=PASS
    if [ "$free_mb" != UNKNOWN ]; then
      need=$min_free_mb
      [ "$est_mb" != UNKNOWN ] && [ $((est_mb * 2)) -gt "$need" ] && need=$((est_mb * 2))
      if [ "$free_mb" -lt "$need" ]; then
        echo "STORAGE_PREFLIGHT=FAIL (filesystem free ${free_mb}MB < required ${need}MB). Free space manually or review releases with: release-maintenance.sh retain <app_root> 5 (dry-run)." >&2
        verdict=FAIL
      fi
    fi
    if [ "$free_inodes" != UNKNOWN ] && [ "$min_free_inodes" -gt 0 ] && [ "$free_inodes" -lt "$min_free_inodes" ]; then
      echo "STORAGE_PREFLIGHT=FAIL (filesystem free inodes $free_inodes < required $min_free_inodes)." >&2
      verdict=FAIL
    fi
    [ "$verdict" = FAIL ] && { echo "STORAGE_PREFLIGHT=FAIL"; exit 1; }
    if [ "$quota_status" = UNKNOWN ]; then echo "STORAGE_PREFLIGHT=PASS_QUOTA_UNKNOWN"; else echo "STORAGE_PREFLIGHT=PASS"; fi
    ;;

  recover-partial)
    sha="${3:-}"; owner="${4:-}"
    sha_ok "$sha" || die "RECOVER_FAIL: not a 40-hex sha"
    target="$releases_root/$sha"
    if [ ! -e "$target" ] && [ ! -L "$target" ]; then echo "PARTIAL_RELEASE_RECOVERY=NONE_NEEDED"; exit 0; fi
    refuse() { echo "PARTIAL_RELEASE_RECOVERY=REFUSED ($1)"; echo "release $sha already exists and is not a verified failed partial release; manual review required" >&2; exit 1; }
    [ -n "$owner" ] && lock_owner_ok "$owner" || refuse "deployment lock not held by this run"
    [ ! -L "$target" ] || refuse "target is a symlink"
    [ -d "$target" ] || refuse "target is not a directory"
    canon="$(readlink -f "$target")"
    [ "$canon" = "$(readlink -f "$releases_root")/$sha" ] || refuse "canonical path outside releases"
    st="$(classify "$sha")"
    case "$st" in
      in_progress|failed) ;;
      success) refuse "release is recorded successful" ;;
      *) refuse "no reliable deployment-attempt metadata (unknown release)" ;;
    esac
    prot="$(protected_list)"
    in_list "$sha" "$prot" && refuse "release is active, rollback-protected or symlink-referenced"
    rm -rf -- "$canon"
    [ ! -e "$canon" ] || refuse "removal did not complete"
    echo "PARTIAL_RELEASE_RECOVERY=REMOVED previous_state=$st"
    ;;

  retain)
    keep="${3:-}"; shift 3 || true
    apply=false; verified=""; owner=""
    while [ "$#" -gt 0 ]; do
      case "$1" in
        --apply) apply=true; shift ;;
        --verified-sha) verified="$2"; shift 2 ;;
        --lock-owner) owner="$2"; shift 2 ;;
        *) die "usage error: $1" 2 ;;
      esac
    done
    [[ "$keep" =~ ^[0-9]+$ ]] && [ "$keep" -ge 1 ] || die "RETAIN_FAIL: keep must be a positive integer"
    case "$(readlink -f "$releases_root" 2>/dev/null)" in */a3-production-app/releases) ;; *) die "RETAIN_FAIL: releases root does not look like an a3-production-app releases directory" ;; esac
    [ -L "$current_link" ] || die "RETAIN_FAIL: current is not a symlink"
    active="$(active_sha)"
    [ -n "$active" ] && [ -d "$releases_root/$active" ] || die "RETAIN_FAIL: active release does not resolve inside releases"
    if [ "$apply" = true ]; then
      sha_ok "$verified" || die "RETAIN_FAIL: --verified-sha (health+version verified by the caller) is required to apply"
      [ "$verified" = "$active" ] || die "RETAIN_FAIL: verified sha is not the active release; cleanup skipped"
      [ "$(classify "$active")" = success ] || die "RETAIN_FAIL: active release is not recorded successful; cleanup skipped"
      [ -n "$owner" ] && lock_owner_ok "$owner" || die "RETAIN_FAIL: deployment lock not held by this run; cleanup skipped"
    fi

    prot="$(protected_list | sort -u)"
    succ_rows=""; unknown_list=""; partial_list=""; unexpected_list=""
    for name in $(ls -1A "$releases_root" 2>/dev/null); do
      full="$releases_root/$name"
      if [ -L "$full" ] || ! sha_ok "$name" || [ ! -d "$full" ]; then unexpected_list="$unexpected_list $name"; continue; fi
      case "$(classify "$name")" in
        success) succ_rows="$succ_rows$(state_get "$name" completed_epoch) $name"$'\n' ;;
        in_progress|failed) partial_list="$partial_list $name" ;;
        *) unknown_list="$unknown_list $name" ;;
      esac
    done
    sorted_success="$(printf '%s' "$succ_rows" | sort -rn | awk '{print $2}')"
    kept_success=0; keep_set=""; candidates=""
    # Protected successes always stay and count toward the keep total.
    for s in $sorted_success; do
      if in_list "$s" "$prot"; then keep_set="$keep_set $s"; kept_success=$((kept_success + 1)); fi
    done
    for s in $sorted_success; do
      in_list "$s" "$prot" && continue
      if [ "$kept_success" -lt "$keep" ]; then keep_set="$keep_set $s"; kept_success=$((kept_success + 1)); else candidates="$candidates $s"; fi
    done

    echo "ACTIVE_RELEASE=$active"
    echo "RETENTION_POLICY=keep_${keep}_successful_including_active"
    echo "MODE=$([ "$apply" = true ] && echo APPLY || echo DRY_RUN)"
    echo "PROTECTED_RELEASE_COUNT=$(echo "$prot" | grep -c . || true)"
    for p in $prot; do echo "PROTECTED: $p"; done
    echo "SUCCESSFUL_COUNT=$(echo "$sorted_success" | grep -c . || true)"
    echo "UNKNOWN_LEGACY_COUNT=$(echo $unknown_list | wc -w | tr -d ' ')"
    for u in $unknown_list; do echo "UNKNOWN_PRESERVED: $u"; done
    for u in $partial_list; do echo "PARTIAL_PRESERVED(manual review): $u"; done
    for u in $unexpected_list; do echo "UNEXPECTED_ENTRY_PRESERVED: $u"; done
    cand_n=$(echo $candidates | wc -w | tr -d ' ')
    echo "OBSOLETE_CANDIDATE_COUNT=$cand_n"
    est_files=0; est_kb=0
    for c in $candidates; do
      f="$(dir_files "$releases_root/$c")"; k="$(dir_kb "$releases_root/$c")"
      echo "CANDIDATE: $c files=$f kb=$k"
      est_files=$((est_files + f)); est_kb=$((est_kb + ${k:-0}))
    done
    echo "ESTIMATED_FILES_RECOVERABLE=$est_files"
    echo "ESTIMATED_STORAGE_RECOVERABLE_MB=$((est_kb / 1024))"
    count_before=$(ls -1A "$releases_root" | wc -l | tr -d ' ')
    echo "RELEASE_COUNT_BEFORE_CLEANUP=$count_before"
    if [ "$apply" != true ]; then echo "RETENTION_STATUS=DRY_RUN_OK"; exit 0; fi

    removed=0; rec_files=0; rec_kb=0; failures=0
    for c in $candidates; do
      full="$releases_root/$c"
      # Re-validate immediately before every removal.
      now_prot="$(protected_list | sort -u)"
      canon="$(readlink -f "$full" 2>/dev/null || true)"
      if [ -L "$full" ] || [ ! -d "$full" ] || ! sha_ok "$c" \
         || [ "$canon" != "$(readlink -f "$releases_root")/$c" ] \
         || [ "$c" = "$(active_sha)" ] || in_list "$c" "$now_prot" \
         || [ "$(classify "$c")" != success ]; then
        echo "REMOVE_SKIPPED_REVALIDATION_FAILED: $c"; failures=$((failures + 1)); continue
      fi
      f="$(dir_files "$full")"; k="$(dir_kb "$full")"
      if rm -rf -- "$canon" && [ ! -e "$canon" ]; then
        echo "REMOVED: $c"; removed=$((removed + 1)); rec_files=$((rec_files + f)); rec_kb=$((rec_kb + ${k:-0}))
      else
        echo "REMOVE_FAILED: $c"; failures=$((failures + 1))
      fi
    done
    echo "RELEASES_REMOVED=$removed"
    echo "ESTIMATED_FILES_RECOVERED=$rec_files"
    echo "ESTIMATED_STORAGE_RECOVERED_MB=$((rec_kb / 1024))"
    echo "RELEASE_COUNT_AFTER=$(ls -1A "$releases_root" | wc -l | tr -d ' ')"
    if [ "$failures" -gt 0 ]; then echo "RETENTION_STATUS=PARTIAL_FAILURE failures=$failures"; exit 4; fi
    echo "RETENTION_STATUS=OK"
    ;;

  *) die "unknown command: $cmd" 2 ;;
esac
