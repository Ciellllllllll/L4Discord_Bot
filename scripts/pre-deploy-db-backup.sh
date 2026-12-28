#!/usr/bin/env bash
set -Eeuo pipefail

umask 077

backup_root=${BACKUP_ROOT:-/opt/L4_DiscordBot/.deploy-db-backups}
database=${1:-}
container=${POSTGRES_CONTAINER:-}
release_sha=${RELEASE_SHA:-}
timestamp=${BACKUP_TIMESTAMP:-$(date -u '+%Y%m%dT%H%M%SZ')}
retention_count=5
partial_file=

fail() {
  printf 'pre-deploy db backup: %s\n' "$1" >&2
  exit 1
}

[[ $# -eq 1 ]] || fail 'usage: pre-deploy-db-backup.sh <database>'
[[ $database =~ ^[A-Za-z_][A-Za-z0-9_]*$ ]] || fail 'invalid database name'
[[ $timestamp =~ ^[0-9]{8}T[0-9]{6}Z$ ]] || fail 'invalid timestamp'
[[ $release_sha =~ ^[0-9a-f]{40}$ ]] || fail 'invalid release SHA'
[[ -n $container ]] || fail 'POSTGRES_CONTAINER is required'
command -v docker >/dev/null || fail 'docker is required'

[[ -n $backup_root && $backup_root == /* ]] || fail "backup root must be an absolute path: $backup_root"
[[ ! -L $backup_root ]] || fail "backup root is unsafe: $backup_root"
if [[ ! -e $backup_root ]]; then
  mkdir -p -- "$backup_root"
fi
[[ -d $backup_root && ! -L $backup_root ]] || fail "backup root is missing or unsafe: $backup_root"

backup_root=$(realpath -e -- "$backup_root")
[[ $backup_root != / ]] || fail 'backup root must not be /'

cleanup_partial() {
  if [[ -n $partial_file && -f $partial_file ]]; then
    rm -f -- "$partial_file"
  fi
}
trap cleanup_partial EXIT
trap 'exit 130' INT
trap 'exit 143' TERM

final_file="$backup_root/pre-deploy-$timestamp-$release_sha.dump"
[[ ! -e $final_file ]] || fail "backup already exists: $final_file"
partial_file=$(mktemp "$backup_root/.partial-pre-deploy-$timestamp-$release_sha-XXXXXX")

# 接続情報は引数やログに含めない。コンテナ内のローカル接続で pg_dump を実行し、標準出力をホストへ書く。
docker exec "$container" pg_dump \
  --username=postgres \
  --dbname="$database" \
  --format=custom \
  --no-password >"$partial_file"
[[ -s $partial_file ]] || fail 'database dump is empty'
docker exec -i "$container" pg_restore --list <"$partial_file" >/dev/null

mv -- "$partial_file" "$final_file"
partial_file=

mapfile -t backups < <(
  while IFS= read -r backup_name; do
    if [[ $backup_name =~ ^pre-deploy-[0-9]{8}T[0-9]{6}Z-[0-9a-f]{40}\.dump$ ]]; then
      printf '%s\n' "$backup_name"
    fi
  done < <(
    find "$backup_root" -mindepth 1 -maxdepth 1 -type f -printf '%f\n'
  ) | sort -r
)

for backup_name in "${backups[@]:$retention_count}"; do
  rm -f -- "$backup_root/$backup_name"
done

printf 'pre-deploy db backup: created %s\n' "$final_file"
