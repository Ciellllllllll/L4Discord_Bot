#!/usr/bin/env bash
set -Eeuo pipefail

# 使い方: offsite-copy.sh <app-data|postgres> <作成済みバックアップのパス>
# OFFSITE_RCLONE_REMOTE が未設定なら何もせず成功で終わる。
# app-data には .env が含まれるため、送信先は rclone の crypt リモートに限る。

fail() {
  printf 'offsite copy: %s\n' "$1" >&2
  exit 1
}

(($# == 2)) || fail 'usage: offsite-copy.sh <app-data|postgres> <backup path>'
kind=$1
source=$2

case "$kind" in
  app-data | postgres) ;;
  *)
    fail "unknown backup kind: $kind"
    ;;
esac

# 未設定のときは rclone の確認も含めて何もしない。
remote=${OFFSITE_RCLONE_REMOTE:-}
[[ -n $remote ]] || exit 0

case "$kind" in
  app-data)
    [[ -f $source && ! -L $source ]] || fail "app data backup file is missing or unsafe: $source"
    ;;
  postgres)
    [[ -d $source && ! -L $source ]] || fail "postgres backup directory is missing or unsafe: $source"
    ;;
esac

[[ $remote =~ ^([^:[:space:]]+):(.+)$ ]] || fail 'OFFSITE_RCLONE_REMOTE must be in remote:path form'
remote_name=${BASH_REMATCH[1]}
[[ $remote_name != -* ]] || fail 'OFFSITE_RCLONE_REMOTE remote name must not start with -'

command -v rclone >/dev/null 2>&1 ||
  fail 'rclone is not installed; install rclone or unset OFFSITE_RCLONE_REMOTE'

# rclone config show の出力には秘密情報が含まれるため、変数に取り込み、type 以外はログへ出さない。
if ! rclone_config=$(rclone config show 2>/dev/null); then
  fail 'could not read rclone configuration'
fi
remote_type=$(printf '%s\n' "$rclone_config" | awk -v section="[$remote_name]" '
  { sub(/\r$/, "") }
  /^[[:space:]]*\[[^]]+\][[:space:]]*$/ {
    line = $0
    gsub(/^[[:space:]]+|[[:space:]]+$/, "", line)
    in_section = (line == section)
    next
  }
  in_section {
    if ($0 ~ /^[[:space:]]*[#;]/ || index($0, "=") == 0) {
      next
    }
    key = $0
    sub(/=.*/, "", key)
    gsub(/^[[:space:]]+|[[:space:]]+$/, "", key)
    if (key == "type") {
      value = $0
      sub(/^[^=]*=/, "", value)
      gsub(/^[[:space:]]+|[[:space:]]+$/, "", value)
      print value
      exit
    }
  }
')
rclone_config=

if [[ $remote_type != crypt ]]; then
  if [[ -n $remote_type ]]; then
    fail "rclone remote '$remote_name' must be type crypt, but is '$remote_type'"
  fi
  fail "rclone remote '$remote_name' was not found or has no type; a crypt remote is required"
fi

# 外部側の古い世代は消さず、作成したバックアップをコピーするだけにする。
case "$kind" in
  app-data)
    destination="${remote%/}/app-data/"
    ;;
  postgres)
    destination="${remote%/}/postgres/$(basename -- "$source")"
    ;;
esac

rclone copy "$source" "$destination" ||
  fail "failed to copy $source to the offsite remote"
