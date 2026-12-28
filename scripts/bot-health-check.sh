#!/usr/bin/env bash
set -Eeuo pipefail

# Bot コンテナの死活監視の結果を調べ、異常が続いたら失敗で終わる。
# systemd の l4-bot-health-check.timer が5分ごとに実行し、失敗を OnFailure で Discord へ知らせる。
#
# 1回目の異常では知らせない。配備や毎日のバックアップで、Bot が数分だけ止まるため。
# 2回続いたときに1度だけ失敗にし、正常に戻るまでは同じ通知を繰り返さない。

container=${BOT_CONTAINER:-l4discord-bot-1}
state_file=${STATE_DIRECTORY:?STATE_DIRECTORY is required}/bot-health

inspect_format='{{.State.Status}} {{if .State.Health}}{{.State.Health.Status}}{{else}}none{{end}} {{.RestartCount}}'
if ! inspected=$(docker inspect --format "$inspect_format" "$container" 2>/dev/null); then
  inspected='missing none 0'
fi
read -r status health restart_count <<<"$inspected"

is_healthy=true
if [[ $status != running || $health == unhealthy ]]; then
  is_healthy=false
fi
# 起動に失敗して再起動を繰り返すと、unhealthy になる前に starting へ戻り続ける。
if [[ $health == starting && $restart_count != 0 ]]; then
  is_healthy=false
fi

summary="$container status=$status health=$health restarts=$restart_count"
if [[ $is_healthy == true ]]; then
  rm -f -- "$state_file"
  printf 'bot health check: ok: %s\n' "$summary"
  exit 0
fi

previous=
if [[ -f $state_file ]]; then
  previous=$(<"$state_file")
fi

case "$previous" in
  suspected)
    printf 'notified\n' >"$state_file"
    printf 'bot health check: Bot の異常が続いています: %s\n' "$summary" >&2
    exit 1
    ;;
  notified)
    printf 'bot health check: still unhealthy (already notified): %s\n' "$summary"
    ;;
  *)
    printf 'suspected\n' >"$state_file"
    printf 'bot health check: unhealthy once, checking again next time: %s\n' "$summary"
    ;;
esac
