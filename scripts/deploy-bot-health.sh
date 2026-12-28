#!/usr/bin/env bash
# 配備後の Bot コンテナが健康で安定しているかを判定する。
# docker-compose.yml の bot.healthcheck（interval 30s, timeout 5s, retries 3, start_period 300s）に合わせる。
#
# 待ち時間の上限:
#   start_period の 300 秒 + 失敗の許容（retries 3 × interval 30s = 90s）
#   + その後の成功確認まで最大 interval 30s = 420 秒。
#   生存ファイルは healthMonitor が 15 秒ごとに更新し、healthcheck は 60 秒以内なら成功するが、
#   起動直後は Discord への接続と migration が終わるまで更新されないため、start_period を含めて待つ。
# 安定確認:
#   healthy を確認してから、次の healthcheck が 1 回終わる時間（interval 30s + timeout 5s = 35s）待ち、
#   同じ条件をもう一度確かめる。healthcheck が無いイメージや unhealthy のままのイメージを誤って成功にしない。
#   最長でも 420 + 35 = 455 秒。ssh-action の command_timeout は、失敗後に前の版へ戻す時間も
#   含めて .github/workflows/deploy-release.yml で 30 分にしている。
health_timeout_seconds=420
health_poll_interval_seconds=10
health_stability_seconds=35

# 使用前に docker_cli 関数を定義しておく。成功なら 0、失敗なら 1 を返す。
wait_for_bot_healthy() {
  local container=$1
  local expected_image=$2
  local max_attempts=$((health_timeout_seconds / health_poll_interval_seconds))
  local has_confirmed_healthy=false
  local attempt=0
  local status
  local restart_count
  local image
  local health

  while true; do
    if ! status=$(docker_cli inspect -f '{{.State.Status}}' "$container"); then
      echo "Failed to inspect the state of bot container $container." >&2
      return 1
    fi
    if ! restart_count=$(docker_cli inspect -f '{{.RestartCount}}' "$container"); then
      echo "Failed to inspect the restart count of bot container $container." >&2
      return 1
    fi
    if ! image=$(docker_cli inspect -f '{{.Config.Image}}' "$container"); then
      echo "Failed to inspect the image of bot container $container." >&2
      return 1
    fi
    if ! health=$(docker_cli inspect -f '{{.State.Health.Status}}' "$container"); then
      echo "Failed to inspect the health of bot container $container." >&2
      return 1
    fi

    if [ "$image" != "$expected_image" ]; then
      echo "Bot container uses image $image, expected $expected_image." >&2
      return 1
    fi
    if [ "$status" != running ]; then
      echo "Bot container is not running (State.Status: $status)." >&2
      return 1
    fi
    if [ "$restart_count" != 0 ]; then
      echo "Bot container has restarted (RestartCount: $restart_count)." >&2
      return 1
    fi

    if [ "$health" = healthy ]; then
      if [ "$has_confirmed_healthy" = true ]; then
        return 0
      fi
      has_confirmed_healthy=true
      sleep "$health_stability_seconds"
      continue
    fi
    if [ "$has_confirmed_healthy" = true ]; then
      echo "Bot container is no longer healthy after ${health_stability_seconds}s (Health.Status: $health)." >&2
      return 1
    fi

    if [ "$attempt" -ge "$max_attempts" ]; then
      echo "Bot container did not become healthy within ${health_timeout_seconds}s (Health.Status: $health)." >&2
      return 1
    fi
    attempt=$((attempt + 1))
    sleep "$health_poll_interval_seconds"
  done
}

# healthcheck を持たない旧イメージを戻したときの判定。
# 旧イメージには healthcheck も生存ファイルも無いため、running と RestartCount 0 だけを見る。
# running を確認してから health_stability_seconds 待ち、同じ条件をもう一度確かめる。
# 使用前に docker_cli 関数を定義しておく。成功なら 0、失敗なら 1 を返す。
wait_for_bot_running() {
  local container=$1
  local expected_image=$2
  local has_confirmed_running=false
  local status
  local restart_count
  local image

  while true; do
    if ! status=$(docker_cli inspect -f '{{.State.Status}}' "$container"); then
      echo "Failed to inspect the state of bot container $container." >&2
      return 1
    fi
    if ! restart_count=$(docker_cli inspect -f '{{.RestartCount}}' "$container"); then
      echo "Failed to inspect the restart count of bot container $container." >&2
      return 1
    fi
    if ! image=$(docker_cli inspect -f '{{.Config.Image}}' "$container"); then
      echo "Failed to inspect the image of bot container $container." >&2
      return 1
    fi

    if [ "$image" != "$expected_image" ]; then
      echo "Bot container uses image $image, expected $expected_image." >&2
      return 1
    fi
    if [ "$status" != running ]; then
      echo "Bot container is not running (State.Status: $status)." >&2
      return 1
    fi
    if [ "$restart_count" != 0 ]; then
      echo "Bot container has restarted (RestartCount: $restart_count)." >&2
      return 1
    fi

    if [ "$has_confirmed_running" = true ]; then
      return 0
    fi
    has_confirmed_running=true
    sleep "$health_stability_seconds"
  done
}

# 戻した Bot の判定。healthcheck がある版なら wait_for_bot_healthy を使い、
# healthcheck が無い版なら wait_for_bot_running を使う。
wait_for_restored_bot() {
  local container=$1
  local expected_image=$2
  local health_probe

  if ! health_probe=$(docker_cli inspect -f '{{if .State.Health}}{{.State.Health.Status}}{{else}}none{{end}}' "$container"); then
    echo "Failed to inspect the healthcheck of bot container $container." >&2
    return 1
  fi
  if [ "$health_probe" = none ]; then
    wait_for_bot_running "$container" "$expected_image"
    return $?
  fi
  wait_for_bot_healthy "$container" "$expected_image"
}
