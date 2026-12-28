#!/usr/bin/env bash
set -euo pipefail

repo_root=$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)
subject="$repo_root/scripts/postgres-backup.sh"
test_root=$(mktemp -d)
trap 'rm -rf -- "$test_root"' EXIT

fail() {
  printf 'FAIL: %s\n' "$1" >&2
  exit 1
}

make_mock_bin() {
  local bin_dir=$1
  mkdir -p "$bin_dir"

  cat >"$bin_dir/pg_dumpall" <<'MOCK'
#!/usr/bin/env bash
set -euo pipefail
printf 'pg_dumpall\t%s\n' "$*" >>"${MOCK_ARGS_LOG:?}"
printf '%s\n' 'CREATE ROLE l4bot;'
MOCK

  cat >"$bin_dir/pg_dump" <<'MOCK'
#!/usr/bin/env bash
set -euo pipefail
output=
database=
create_requested=false
args=$*
while (($#)); do
  case "$1" in
    --create)
      create_requested=true
      shift
      ;;
    --file)
      output=$2
      shift 2
      ;;
    --dbname)
      database=$2
      shift 2
      ;;
    *)
      shift
      ;;
  esac
done
[[ -n "$output" && -n "$database" ]]
[[ $create_requested == true ]]
printf 'pg_dump\t%s\n' "$args" >>"${MOCK_ARGS_LOG:?}"
if [[ ${FAIL_DB:-} == "$database" ]]; then
  exit 23
fi
printf 'dump:%s\n' "$database" >"$output"
MOCK

  cat >"$bin_dir/pg_restore" <<'MOCK'
#!/usr/bin/env bash
set -euo pipefail
file=${@: -1}
[[ -s "$file" ]]
printf 'archive:%s\n' "$file"
MOCK

  cat >"$bin_dir/rclone" <<'MOCK'
#!/usr/bin/env bash
set -euo pipefail
printf '%s\n' "$*" >>"${MOCK_RCLONE_LOG:?}"
case "${1:-}" in
  config)
    [[ ${2:-} == show && $# -eq 2 ]] || exit 64
    printf '[offsite]\ntype = %s\npassword = POSTGRES_BACKUP_SECRET\n' "${MOCK_RCLONE_TYPE:-crypt}"
    ;;
  copy)
    [[ $# -eq 3 ]] || exit 64
    if [[ ${FAIL_RCLONE_COPY:-} == 1 ]]; then
      exit 23
    fi
    ;;
  *)
    exit 64
    ;;
esac
MOCK

  chmod +x "$bin_dir/pg_dumpall" "$bin_dir/pg_dump" "$bin_dir/pg_restore" "$bin_dir/rclone"
}

seed_snapshots() {
  local backup_root=$1
  mkdir -p "$backup_root"
  local day
  for day in $(seq -w 1 31); do
    mkdir "$backup_root/backup-202608${day}T060000+0900"
    printf 'keep\n' >"$backup_root/backup-202608${day}T060000+0900/marker"
  done
  for day in $(seq -w 1 30); do
    mkdir "$backup_root/backup-Z$day"
  done
  mkdir "$backup_root/do-not-delete"
}

count_valid_snapshots() {
  local backup_root=$1
  local count=0 name
  while IFS= read -r name; do
    if [[ $name =~ ^backup-[0-9]{8}T[0-9]{6}[+-][0-9]{4}$ ]]; then
      ((count += 1))
    fi
  done < <(find "$backup_root" -mindepth 1 -maxdepth 1 -type d -printf '%f\n')
  printf '%s\n' "$count"
}

run_success_case() {
  local case_root="$test_root/success"
  local backup_root="$case_root/backups"
  local mock_bin="$case_root/bin"
  make_mock_bin "$mock_bin"
  seed_snapshots "$backup_root"

  PATH="$mock_bin:$PATH" \
  BACKUP_ROOT="$backup_root" \
  BACKUP_TIMESTAMP=20260901T060000+0900 \
  PG_BIN="$mock_bin" \
  PGHOST=127.0.0.1 \
  PGPORT=6543 \
  PGUSER=backupuser \
  MOCK_ARGS_LOG="$case_root/args.log" \
  MOCK_RCLONE_LOG="$case_root/rclone.log" \
  OFFSITE_RCLONE_REMOTE= \
    bash "$subject"

  local snapshot="$backup_root/backup-20260901T060000+0900"
  [[ -s "$snapshot/globals.sql" ]] || fail 'globals.sql was not published'
  [[ -s "$snapshot/l4discord.dump" ]] || fail 'l4discord dump was not published'
  [[ -s "$snapshot/zeta.dump" ]] || fail 'zeta dump was not published'
  [[ -s "$snapshot/SHA256SUMS" ]] || fail 'checksum manifest was not published'
  (
    cd "$snapshot"
    sha256sum -c SHA256SUMS >/dev/null
  ) || fail 'checksum manifest verification failed'
  grep -Fq '  zeta.dump' "$snapshot/SHA256SUMS" || fail 'zeta.dump was missing from SHA256SUMS'
  grep -Fq $'pg_dumpall\t--host=127.0.0.1 --port=6543 --username=backupuser --globals-only' "$case_root/args.log" ||
    fail 'pg_dumpall connection settings were not forwarded'
  grep -Fq $'pg_dump\t--host=127.0.0.1 --port=6543 --username=backupuser --dbname l4discord --create --format=custom --file' "$case_root/args.log" ||
    fail 'pg_dump connection settings were not forwarded'
  grep -Fq $'pg_dump\t--host=127.0.0.1 --port=6543 --username=backupuser --dbname zeta --create --format=custom --file' "$case_root/args.log" ||
    fail 'pg_dump did not run for zeta'
  [[ -d "$backup_root/do-not-delete" ]] || fail 'unrelated directory was deleted'
  [[ ! -e "$backup_root/backup-20260801T060000+0900" ]] || fail 'oldest snapshot was retained'
  [[ ! -e "$backup_root/backup-20260802T060000+0900" ]] || fail 'second oldest snapshot was retained'
  [[ -d "$backup_root/backup-Z01" ]] || fail 'invalid backup-like directory was deleted'

  local count
  count=$(count_valid_snapshots "$backup_root")
  [[ $count -eq 30 ]] || fail "expected 30 snapshots, found $count"
  if [[ -e "$case_root/rclone.log" ]]; then
    fail 'rclone was called without OFFSITE_RCLONE_REMOTE'
  fi
}

run_failure_case() {
  local case_root="$test_root/failure"
  local backup_root="$case_root/backups"
  local mock_bin="$case_root/bin"
  make_mock_bin "$mock_bin"
  seed_snapshots "$backup_root"

  if BACKUP_ROOT="$backup_root" \
    BACKUP_TIMESTAMP=20260901T060000+0900 \
    PG_BIN="$mock_bin" \
    PGHOST=127.0.0.1 \
    PGPORT=6543 \
    PGUSER=backupuser \
    MOCK_ARGS_LOG="$case_root/args.log" \
    MOCK_RCLONE_LOG="$case_root/rclone.log" \
    OFFSITE_RCLONE_REMOTE= \
    FAIL_DB=zeta \
      bash "$subject"; then
    fail 'backup unexpectedly succeeded'
  fi

  local count
  count=$(count_valid_snapshots "$backup_root")
  [[ $count -eq 31 ]] || fail "failed backup changed retention count to $count"
  [[ ! -e "$backup_root/backup-20260901T060000+0900" ]] || fail 'failed snapshot was published'
  [[ -d "$backup_root/do-not-delete" ]] || fail 'failed backup deleted unrelated data'
  if find "$backup_root" -mindepth 1 -maxdepth 1 -name '.partial-*' | grep -q .; then
    fail 'partial backup was not cleaned up'
  fi
}

run_offsite_success_case() {
  local case_root="$test_root/offsite-success"
  local backup_root="$case_root/backups"
  local mock_bin="$case_root/bin"
  make_mock_bin "$mock_bin"
  mkdir -p "$backup_root"

  PATH="$mock_bin:$PATH" \
  BACKUP_ROOT="$backup_root" \
  BACKUP_TIMESTAMP=20260901T060000+0900 \
  PG_BIN="$mock_bin" \
  PGHOST=127.0.0.1 \
  PGPORT=6543 \
  PGUSER=backupuser \
  MOCK_ARGS_LOG="$case_root/args.log" \
  MOCK_RCLONE_LOG="$case_root/rclone.log" \
  OFFSITE_RCLONE_REMOTE=offsite:l4/backup \
    bash "$subject"

  local snapshot="$backup_root/backup-20260901T060000+0900"
  [[ -s "$snapshot/l4discord.dump" ]] || fail 'local snapshot is missing after offsite copy'
  grep -Fqx 'config show' "$case_root/rclone.log" || fail 'rclone config was not checked'
  grep -Fqx "copy $snapshot offsite:l4/backup/postgres/backup-20260901T060000+0900" \
    "$case_root/rclone.log" || fail 'postgres snapshot was not copied offsite'
}

run_offsite_failure_case() {
  local case_root="$test_root/offsite-failure"
  local backup_root="$case_root/backups"
  local mock_bin="$case_root/bin"
  make_mock_bin "$mock_bin"
  mkdir -p "$backup_root"

  if PATH="$mock_bin:$PATH" \
    BACKUP_ROOT="$backup_root" \
    BACKUP_TIMESTAMP=20260901T060000+0900 \
    PG_BIN="$mock_bin" \
    PGHOST=127.0.0.1 \
    PGPORT=6543 \
    PGUSER=backupuser \
    MOCK_ARGS_LOG="$case_root/args.log" \
    MOCK_RCLONE_LOG="$case_root/rclone.log" \
    OFFSITE_RCLONE_REMOTE=offsite:l4/backup \
    FAIL_RCLONE_COPY=1 \
      bash "$subject" 2>/dev/null; then
    fail 'postgres backup succeeded although the offsite copy failed'
  fi

  local snapshot="$backup_root/backup-20260901T060000+0900"
  [[ -s "$snapshot/globals.sql" ]] || fail 'local snapshot was removed after the offsite copy failed'
  [[ -s "$snapshot/l4discord.dump" ]] || fail 'local snapshot dump was removed after the offsite copy failed'
  [[ -s "$snapshot/SHA256SUMS" ]] || fail 'local snapshot checksum was removed after the offsite copy failed'
  grep -q '^copy ' "$case_root/rclone.log" || fail 'offsite copy was not attempted'
  if find "$backup_root" -mindepth 1 -maxdepth 1 -name '.partial-*' | grep -q .; then
    fail 'partial backup remained after the offsite copy failed'
  fi
}

run_offsite_non_crypt_case() {
  local case_root="$test_root/offsite-non-crypt"
  local backup_root="$case_root/backups"
  local mock_bin="$case_root/bin"
  make_mock_bin "$mock_bin"
  mkdir -p "$backup_root"

  if PATH="$mock_bin:$PATH" \
    BACKUP_ROOT="$backup_root" \
    BACKUP_TIMESTAMP=20260901T060000+0900 \
    PG_BIN="$mock_bin" \
    PGHOST=127.0.0.1 \
    PGPORT=6543 \
    PGUSER=backupuser \
    MOCK_ARGS_LOG="$case_root/args.log" \
    MOCK_RCLONE_LOG="$case_root/rclone.log" \
    OFFSITE_RCLONE_REMOTE=offsite:l4/backup \
    MOCK_RCLONE_TYPE=sftp \
      bash "$subject" 2>/dev/null; then
    fail 'postgres backup succeeded although the offsite remote was not crypt'
  fi

  local snapshot="$backup_root/backup-20260901T060000+0900"
  [[ -s "$snapshot/l4discord.dump" ]] || fail 'local snapshot was removed after rejecting the offsite remote'
  if grep -q '^copy ' "$case_root/rclone.log"; then
    fail 'postgres snapshot was copied to a non-crypt offsite remote'
  fi
}

run_success_case
run_failure_case
run_offsite_success_case
run_offsite_failure_case
run_offsite_non_crypt_case
printf 'postgres backup tests passed\n'
