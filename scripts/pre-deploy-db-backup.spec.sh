#!/usr/bin/env bash
set -euo pipefail

repo_root=$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)
subject="$repo_root/scripts/pre-deploy-db-backup.sh"
test_root=$(mktemp -d)
trap 'rm -rf -- "$test_root"' EXIT
release_sha=0123456789abcdef0123456789abcdef01234567

fail() {
  printf 'FAIL: %s\n' "$1" >&2
  exit 1
}

make_mock_bin() {
  local bin_dir=$1
  mkdir -p "$bin_dir"

  cat >"$bin_dir/docker" <<'MOCK'
#!/usr/bin/env bash
set -euo pipefail
printf '%s\n' "$*" >>"${MOCK_DOCKER_LOG:?}"
[[ $1 == exec ]] || exit 64
shift
interactive=false
if [[ ${1:-} == -i ]]; then
  interactive=true
  shift
fi
container=$1
shift
command_name=$1
shift
case "$command_name" in
  pg_dump)
    if [[ ${FAIL_PG_DUMP:-0} == 1 ]]; then
      printf 'partial dump'
      exit 23
    fi
    printf 'PGBACKUP:%s:%s\n' "$container" "$*"
    ;;
  pg_restore)
    [[ $interactive == true ]] || exit 65
    [[ $1 == --list ]]
    dump_data=$(cat)
    if [[ ${FAIL_PG_RESTORE:-0} == 1 ]]; then
      exit 1
    fi
    [[ $dump_data == PGBACKUP:* ]] || exit 1
    printf 'restore list\n'
    ;;
  *)
    exit 64
    ;;
esac
MOCK

  chmod +x "$bin_dir/docker"
}

run_backup() {
  local case_root=$1
  shift
  env \
    PATH="$case_root/bin:$PATH" \
    BACKUP_ROOT="$case_root/backups" \
    POSTGRES_CONTAINER=test-postgres \
    RELEASE_SHA="$release_sha" \
    MOCK_DOCKER_LOG="$case_root/docker.log" \
    "$@" \
    bash "$subject" l4discord
}

setup_case() {
  local case_root="$test_root/$1"
  make_mock_bin "$case_root/bin"
  : >"$case_root/docker.log"
  printf '%s\n' "$case_root"
}

run_success_case() {
  local case_root
  case_root=$(setup_case success)
  run_backup "$case_root" BACKUP_TIMESTAMP=20261228T120000Z >/dev/null

  local backup_file="$case_root/backups/pre-deploy-20261228T120000Z-$release_sha.dump"
  [[ -s $backup_file ]] || fail 'backup was not published'
  grep -Fqx "PGBACKUP:test-postgres:--username=postgres --dbname=l4discord --format=custom --no-password" "$backup_file" ||
    fail 'dump output was not written to the backup file'
  grep -Fqx 'exec test-postgres pg_dump --username=postgres --dbname=l4discord --format=custom --no-password' \
    "$case_root/docker.log" || fail 'pg_dump was not run inside the postgres container'
  grep -Fqx 'exec -i test-postgres pg_restore --list' "$case_root/docker.log" ||
    fail 'dump was not verified inside the postgres container'
  awk '
    /pg_dump/ { dump_at = NR }
    /pg_restore/ { restore_at = NR }
    END { exit !(dump_at && restore_at && dump_at < restore_at) }
  ' "$case_root/docker.log" || fail 'verification ran before the dump'
  [[ $(stat -c '%a' "$case_root/backups") == 700 ]] || [[ $OSTYPE == cygwin || $OSTYPE == msys ]] ||
    fail 'backup directory is readable by other users'
  [[ $(stat -c '%a' "$backup_file") == 600 ]] || [[ $OSTYPE == cygwin || $OSTYPE == msys ]] ||
    fail 'backup file is readable by other users'
}

run_dump_failure_case() {
  local case_root
  case_root=$(setup_case dump-failure)
  mkdir -p "$case_root/backups"
  printf 'old\n' >"$case_root/backups/pre-deploy-20261201T120000Z-$release_sha.dump"

  if run_backup "$case_root" BACKUP_TIMESTAMP=20261228T120000Z FAIL_PG_DUMP=1 2>/dev/null; then
    fail 'backup succeeded although pg_dump failed'
  fi

  [[ ! -e "$case_root/backups/pre-deploy-20261228T120000Z-$release_sha.dump" ]] ||
    fail 'failed dump was published'
  [[ -e "$case_root/backups/pre-deploy-20261201T120000Z-$release_sha.dump" ]] ||
    fail 'failed dump removed an old backup'
  if find "$case_root/backups" -mindepth 1 -maxdepth 1 -name '.partial-*' | grep -q .; then
    fail 'partial dump was not cleaned up after pg_dump failure'
  fi
}

run_validation_failure_case() {
  local case_root
  case_root=$(setup_case validation-failure)
  mkdir -p "$case_root/backups"

  if run_backup "$case_root" BACKUP_TIMESTAMP=20261228T120000Z FAIL_PG_RESTORE=1 2>/dev/null; then
    fail 'backup succeeded although dump verification failed'
  fi

  [[ ! -e "$case_root/backups/pre-deploy-20261228T120000Z-$release_sha.dump" ]] ||
    fail 'unverified dump was published'
  if find "$case_root/backups" -mindepth 1 -maxdepth 1 -name '.partial-*' | grep -q .; then
    fail 'partial dump was not cleaned up after verification failure'
  fi
}

run_retention_case() {
  local case_root
  case_root=$(setup_case retention)
  local backups="$case_root/backups"
  local day
  mkdir -p "$backups"
  for day in 01 02 03 04 05 06 07 08; do
    printf 'old\n' >"$backups/pre-deploy-202612${day}T120000Z-$release_sha.dump"
  done
  printf 'keep\n' >"$backups/pre-deploy-latest.dump"
  printf 'keep\n' >"$backups/unrelated.dump"
  printf 'keep\n' >"$backups/pre-deploy-20261201T120000Z-not-a-sha.dump"

  run_backup "$case_root" BACKUP_TIMESTAMP=20261228T120000Z >/dev/null

  local count
  count=$(find "$backups" -mindepth 1 -maxdepth 1 -type f -name 'pre-deploy-*.dump' |
    grep -Ec '/pre-deploy-[0-9]{8}T[0-9]{6}Z-[0-9a-f]{40}\.dump$')
  [[ $count -eq 5 ]] || fail "expected 5 retained backups, found $count"
  [[ -e "$backups/pre-deploy-20261228T120000Z-$release_sha.dump" ]] || fail 'new backup was not retained'
  [[ -e "$backups/pre-deploy-20261205T120000Z-$release_sha.dump" ]] || fail 'fifth backup was deleted'
  [[ ! -e "$backups/pre-deploy-20261204T120000Z-$release_sha.dump" ]] || fail 'sixth backup was retained'
  [[ ! -e "$backups/pre-deploy-20261201T120000Z-$release_sha.dump" ]] || fail 'oldest backup was retained'
  [[ -e "$backups/pre-deploy-latest.dump" ]] || fail 'invalid backup-like file was deleted'
  [[ -e "$backups/unrelated.dump" ]] || fail 'unmanaged file was deleted'
  [[ -e "$backups/pre-deploy-20261201T120000Z-not-a-sha.dump" ]] ||
    fail 'file with invalid release name was deleted'
}

run_success_case
run_dump_failure_case
run_validation_failure_case
run_retention_case
printf 'pre-deploy db backup tests passed\n'
