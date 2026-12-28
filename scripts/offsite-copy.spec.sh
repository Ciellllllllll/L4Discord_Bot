#!/usr/bin/env bash
set -euo pipefail

repo_root=$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)
subject="$repo_root/scripts/offsite-copy.sh"
test_root=$(mktemp -d)
trap 'rm -rf -- "$test_root"' EXIT

fail() {
  printf 'FAIL: %s\n' "$1" >&2
  exit 1
}

make_mock_bin() {
  local bin_dir=$1
  mkdir -p "$bin_dir"

  cat >"$bin_dir/rclone" <<'MOCK'
#!/usr/bin/env bash
set -euo pipefail
printf '%s\n' "$*" >>"${MOCK_RCLONE_LOG:?}"
case "${1:-}" in
  config)
    [[ ${2:-} == show && $# -eq 2 ]] || exit 64
    if [[ ${FAIL_CONFIG_SHOW:-} == 1 ]]; then
      printf 'config show failed: %s\n' "${MOCK_SECRET:-}" >&2
      exit 1
    fi
    cat "${MOCK_RCLONE_CONFIG:?}"
    ;;
  copy)
    [[ $# -eq 3 ]] || exit 64
    if [[ ${FAIL_COPY:-} == 1 ]]; then
      exit 23
    fi
    ;;
  *)
    exit 64
    ;;
esac
MOCK

  chmod +x "$bin_dir/rclone"
}

write_config() {
  local path=$1
  local type=$2
  cat >"$path" <<CONFIG
[offsite]
type = $type
remote = storage.example:encrypted
password = SUPER_SECRET_PASSWORD_VALUE

[other]
type = crypt
password = OTHER_SECRET_VALUE
CONFIG
}

setup_case() {
  local case_root="$test_root/$1"
  make_mock_bin "$case_root/bin"
  mkdir -p "$case_root/backups/backup-20260901T060000+0900"
  printf 'payload\n' >"$case_root/backups/backup-text-20261020-040000.tar.gz"
  printf 'sql\n' >"$case_root/backups/backup-20260901T060000+0900/globals.sql"
  printf '%s\n' "$case_root"
}

run_offsite() {
  local case_root=$1
  shift
  env \
    PATH="$case_root/bin:$PATH" \
    MOCK_RCLONE_LOG="$case_root/rclone.log" \
    MOCK_RCLONE_CONFIG="$case_root/rclone.conf" \
    OFFSITE_RCLONE_REMOTE= \
    "$@" \
    bash "$subject" "${ARGS[@]}"
}

run_unset_case() {
  local case_root
  case_root=$(setup_case unset)
  write_config "$case_root/rclone.conf" crypt

  ARGS=(app-data "$case_root/backups/backup-text-20261020-040000.tar.gz")
  run_offsite "$case_root"
  ARGS=(postgres "$case_root/backups/backup-20260901T060000+0900")
  run_offsite "$case_root"

  if [[ -e "$case_root/rclone.log" ]]; then
    fail 'rclone was called while OFFSITE_RCLONE_REMOTE was unset'
  fi
}

run_app_data_success_case() {
  local case_root
  case_root=$(setup_case app-data)
  write_config "$case_root/rclone.conf" crypt

  local archive="$case_root/backups/backup-text-20261020-040000.tar.gz"
  local output
  ARGS=(app-data "$archive")
  output=$(run_offsite "$case_root" OFFSITE_RCLONE_REMOTE=offsite:l4/backup 2>&1)

  grep -Fqx 'config show' "$case_root/rclone.log" || fail 'rclone config was not checked'
  grep -Fqx "copy $archive offsite:l4/backup/app-data/" "$case_root/rclone.log" ||
    fail 'app data backup was not copied to the expected destination'
  [[ -s $archive ]] || fail 'local app data backup disappeared'
  if [[ $output == *SUPER_SECRET_PASSWORD_VALUE* || $output == *OTHER_SECRET_VALUE* ]]; then
    fail 'rclone config secrets were written to the output'
  fi
}

run_postgres_success_case() {
  local case_root
  case_root=$(setup_case postgres)
  write_config "$case_root/rclone.conf" crypt

  local snapshot="$case_root/backups/backup-20260901T060000+0900"
  ARGS=(postgres "$snapshot")
  run_offsite "$case_root" OFFSITE_RCLONE_REMOTE=offsite:l4/backup/

  grep -Fqx "copy $snapshot offsite:l4/backup/postgres/backup-20260901T060000+0900" \
    "$case_root/rclone.log" || fail 'postgres backup was not copied to the expected destination'
}

run_copy_failure_case() {
  local case_root
  case_root=$(setup_case copy-failure)
  write_config "$case_root/rclone.conf" crypt

  local archive="$case_root/backups/backup-text-20261020-040000.tar.gz"
  ARGS=(app-data "$archive")
  if run_offsite "$case_root" OFFSITE_RCLONE_REMOTE=offsite:l4/backup FAIL_COPY=1 \
    2>"$case_root/stderr"; then
    fail 'copy failure did not fail the script'
  fi

  [[ -s $archive ]] || fail 'local backup was removed after the copy failed'
  grep -Fq 'failed to copy' "$case_root/stderr" || fail 'copy failure was not explained'
}

run_non_crypt_case() {
  local case_root
  case_root=$(setup_case non-crypt)
  write_config "$case_root/rclone.conf" sftp

  local archive="$case_root/backups/backup-text-20261020-040000.tar.gz"
  ARGS=(app-data "$archive")
  if run_offsite "$case_root" OFFSITE_RCLONE_REMOTE=offsite:l4/backup 2>"$case_root/stderr"; then
    fail 'non-crypt remote was accepted'
  fi

  if grep -q '^copy ' "$case_root/rclone.log"; then
    fail 'backup was copied to a non-crypt remote'
  fi
  grep -Fq 'must be type crypt' "$case_root/stderr" || fail 'non-crypt rejection was not explained'
  [[ -s $archive ]] || fail 'local backup was removed after rejecting the remote'
  if grep -Fq 'SUPER_SECRET_PASSWORD_VALUE' "$case_root/stderr"; then
    fail 'rclone config secrets were written to the error output'
  fi
}

run_missing_remote_case() {
  local case_root
  case_root=$(setup_case missing-remote)
  write_config "$case_root/rclone.conf" crypt

  local archive="$case_root/backups/backup-text-20261020-040000.tar.gz"
  ARGS=(app-data "$archive")
  if run_offsite "$case_root" OFFSITE_RCLONE_REMOTE=unknown:l4/backup 2>"$case_root/stderr"; then
    fail 'unknown remote was accepted'
  fi

  if grep -q '^copy ' "$case_root/rclone.log"; then
    fail 'backup was copied to an unknown remote'
  fi
  grep -Fq 'was not found' "$case_root/stderr" || fail 'unknown remote rejection was not explained'
  [[ -s $archive ]] || fail 'local backup was removed after rejecting the remote'
}

run_config_failure_case() {
  local case_root
  case_root=$(setup_case config-failure)
  write_config "$case_root/rclone.conf" crypt

  local archive="$case_root/backups/backup-text-20261020-040000.tar.gz"
  ARGS=(app-data "$archive")
  if run_offsite "$case_root" OFFSITE_RCLONE_REMOTE=offsite:l4/backup \
    FAIL_CONFIG_SHOW=1 MOCK_SECRET=CONFIG_FAILURE_SECRET 2>"$case_root/stderr"; then
    fail 'failed rclone config show was ignored'
  fi

  if grep -q '^copy ' "$case_root/rclone.log"; then
    fail 'backup was copied although the remote type could not be checked'
  fi
  grep -Fq 'could not read rclone configuration' "$case_root/stderr" ||
    fail 'config read failure was not explained'
  if grep -Fq 'CONFIG_FAILURE_SECRET' "$case_root/stderr"; then
    fail 'rclone config failure output was written to the error output'
  fi
}

run_missing_rclone_case() {
  local case_root
  case_root=$(setup_case missing-rclone)
  mkdir -p "$case_root/empty-bin"

  local archive="$case_root/backups/backup-text-20261020-040000.tar.gz"
  if PATH="$case_root/empty-bin" \
    OFFSITE_RCLONE_REMOTE=offsite:l4/backup \
    "$BASH" "$subject" app-data "$archive" 2>"$case_root/stderr"; then
    fail 'missing rclone was ignored'
  fi

  grep -Fq 'rclone is not installed' "$case_root/stderr" || fail 'missing rclone was not explained'
  [[ -s $archive ]] || fail 'local backup was removed after missing rclone'
}

run_invalid_remote_case() {
  local case_root
  case_root=$(setup_case invalid-remote)
  write_config "$case_root/rclone.conf" crypt

  local archive="$case_root/backups/backup-text-20261020-040000.tar.gz"
  ARGS=(app-data "$archive")
  if run_offsite "$case_root" OFFSITE_RCLONE_REMOTE=not-a-remote 2>"$case_root/stderr"; then
    fail 'invalid OFFSITE_RCLONE_REMOTE was accepted'
  fi

  if [[ -e "$case_root/rclone.log" ]]; then
    fail 'rclone was called for an invalid OFFSITE_RCLONE_REMOTE'
  fi
  grep -Fq 'remote:path' "$case_root/stderr" || fail 'invalid remote format was not explained'
}

run_unset_case
run_app_data_success_case
run_postgres_success_case
run_copy_failure_case
run_non_crypt_case
run_missing_remote_case
run_config_failure_case
run_missing_rclone_case
run_invalid_remote_case
printf 'offsite copy tests passed\n'
