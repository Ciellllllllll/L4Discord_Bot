#!/usr/bin/env bash
# 配備後の Bot コンテナやワーカーコンテナが健康で安定しているかを判定する。
# bot の docker-compose.yml の healthcheck（interval 30s, timeout 5s, retries 3, start_period 300s）に合わせる。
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
#   含めて .github/workflows/deploy-release.yml で 45 分にしている。
health_timeout_seconds=420
health_poll_interval_seconds=10
health_stability_seconds=35

# 使用前に docker_cli 関数を定義しておく。成功なら 0、失敗なら 1 を返す。
wait_for_service_healthy() {
  local service=$1
  local container=$2
  local expected_image=$3
  local max_attempts=$((health_timeout_seconds / health_poll_interval_seconds))
  local has_confirmed_healthy=false
  local attempt=0
  local status
  local restart_count
  local image
  local health

  while true; do
    if ! status=$(docker_cli inspect -f '{{.State.Status}}' "$container"); then
      echo "Failed to inspect the state of $service container $container." >&2
      return 1
    fi
    if ! restart_count=$(docker_cli inspect -f '{{.RestartCount}}' "$container"); then
      echo "Failed to inspect the restart count of $service container $container." >&2
      return 1
    fi
    if ! image=$(docker_cli inspect -f '{{.Config.Image}}' "$container"); then
      echo "Failed to inspect the image of $service container $container." >&2
      return 1
    fi
    if ! health=$(docker_cli inspect -f '{{.State.Health.Status}}' "$container"); then
      echo "Failed to inspect the health of $service container $container." >&2
      return 1
    fi

    if [ "$image" != "$expected_image" ]; then
      echo "$service container uses image $image, expected $expected_image." >&2
      return 1
    fi
    if [ "$status" != running ]; then
      echo "$service container is not running (State.Status: $status)." >&2
      return 1
    fi
    if [ "$restart_count" != 0 ]; then
      echo "$service container has restarted (RestartCount: $restart_count)." >&2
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
      echo "$service container is no longer healthy after ${health_stability_seconds}s (Health.Status: $health)." >&2
      return 1
    fi

    if [ "$attempt" -ge "$max_attempts" ]; then
      echo "$service container did not become healthy within ${health_timeout_seconds}s (Health.Status: $health)." >&2
      return 1
    fi
    attempt=$((attempt + 1))
    sleep "$health_poll_interval_seconds"
  done
}

# 使用前に docker_cli 関数を定義しておく。成功なら 0、失敗なら 1 を返す。
wait_for_bot_healthy() {
  wait_for_service_healthy Bot "$1" "$2"
}

# healthcheck を持たない旧イメージを戻したときの判定。
# 旧イメージには healthcheck も生存ファイルも無いため、running と RestartCount 0 だけを見る。
# running を確認してから health_stability_seconds 待ち、同じ条件をもう一度確かめる。
# 使用前に docker_cli 関数を定義しておく。成功なら 0、失敗なら 1 を返す。
wait_for_service_running() {
  local service=$1
  local container=$2
  local expected_image=$3
  local has_confirmed_running=false
  local status
  local restart_count
  local image

  while true; do
    if ! status=$(docker_cli inspect -f '{{.State.Status}}' "$container"); then
      echo "Failed to inspect the state of $service container $container." >&2
      return 1
    fi
    if ! restart_count=$(docker_cli inspect -f '{{.RestartCount}}' "$container"); then
      echo "Failed to inspect the restart count of $service container $container." >&2
      return 1
    fi
    if ! image=$(docker_cli inspect -f '{{.Config.Image}}' "$container"); then
      echo "Failed to inspect the image of $service container $container." >&2
      return 1
    fi

    if [ "$image" != "$expected_image" ]; then
      echo "$service container uses image $image, expected $expected_image." >&2
      return 1
    fi
    if [ "$status" != running ]; then
      echo "$service container is not running (State.Status: $status)." >&2
      return 1
    fi
    if [ "$restart_count" != 0 ]; then
      echo "$service container has restarted (RestartCount: $restart_count)." >&2
      return 1
    fi

    if [ "$has_confirmed_running" = true ]; then
      return 0
    fi
    has_confirmed_running=true
    sleep "$health_stability_seconds"
  done
}

# 使用前に docker_cli 関数を定義しておく。成功なら 0、失敗なら 1 を返す。
wait_for_bot_running() {
  wait_for_service_running Bot "$1" "$2"
}

# 戻したサービスの判定。healthcheck がある版なら wait_for_service_healthy を使い、
# healthcheck が無い版なら wait_for_service_running を使う。
wait_for_restored_service() {
  local service=$1
  local container=$2
  local expected_image=$3
  local health_probe

  if ! health_probe=$(docker_cli inspect -f '{{if .State.Health}}{{.State.Health.Status}}{{else}}none{{end}}' "$container"); then
    echo "Failed to inspect the healthcheck of $service container $container." >&2
    return 1
  fi
  if [ "$health_probe" = none ]; then
    wait_for_service_running "$service" "$container" "$expected_image"
    return $?
  fi
  wait_for_service_healthy "$service" "$container" "$expected_image"
}

# 戻した Bot の判定。
wait_for_restored_bot() {
  wait_for_restored_service Bot "$1" "$2"
}
