#!/usr/bin/env bash
set -euo pipefail

repo_root=$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)
subject="$repo_root/scripts/deploy-bot-health.sh"
test_root=$(mktemp -d)
trap 'rm -rf -- "$test_root"' EXIT
container=test-bot-container
expected_image=ghcr.io/ciellllllllll/l4discord_bot:0123456789abcdef0123456789abcdef01234567
wrong_image=ghcr.io/ciellllllllll/l4discord_bot:ffffffffffffffffffffffffffffffffffffffff

fail() {
  printf 'FAIL: %s\n' "$1" >&2
  exit 1
}

# shellcheck source=scripts/deploy-bot-health.sh
source "$subject"

make_mock_bin() {
  local bin_dir=$1
  mkdir -p "$bin_dir"

  cat >"$bin_dir/docker" <<'MOCK'
#!/usr/bin/env bash
set -euo pipefail
printf '%s\n' "$*" >>"$MOCK_DOCKER_LOG"
[[ $1 == inspect ]] || exit 64
shift
[[ $1 == -f ]] || exit 64
format=$2
[[ $3 == "$MOCK_CONTAINER" ]] || exit 65

case "$format" in
  '{{.State.Status}}') key=status ;;
  '{{.RestartCount}}') key=restart_count ;;
  '{{.Config.Image}}') key=image ;;
  '{{.State.Health.Status}}') key=health ;;
  '{{if .State.Health}}{{.State.Health.Status}}{{else}}none{{end}}') key=health_probe ;;
  *) exit 64 ;;
esac

count_file="$MOCK_STATE_DIR/$key.count"
count=0
if [[ -f $count_file ]]; then
  count=$(<"$count_file")
fi
count=$((count + 1))
printf '%s\n' "$count" >"$count_file"

case "$key" in
  status)
    if [[ $MOCK_MODE == stop && $count -ge 2 ]]; then
      printf 'exited\n'
    else
      printf 'running\n'
    fi
    ;;
  restart_count)
    if [[ $MOCK_MODE == restart && $count -ge 2 ]]; then
      printf '1\n'
    elif [[ $MOCK_MODE == restart_after_healthy && $count -ge 2 ]]; then
      printf '1\n'
    else
      printf '0\n'
    fi
    ;;
  image)
    if [[ $MOCK_MODE == wrong_image ]]; then
      printf '%s\n' "$MOCK_WRONG_IMAGE"
    else
      printf '%s\n' "$MOCK_EXPECTED_IMAGE"
    fi
    ;;
  health)
    case "$MOCK_MODE" in
      healthy_after_2)
        if [[ $count -ge 3 ]]; then
          printf 'healthy\n'
        else
          printf 'starting\n'
        fi
        ;;
      unstable)
        if [[ $count -eq 1 ]]; then
          printf 'healthy\n'
        else
          printf 'unhealthy\n'
        fi
        ;;
      restart_after_healthy)
        printf 'healthy\n'
        ;;
      *)
        printf 'starting\n'
        ;;
    esac
    ;;
  health_probe)
    printf 'starting\n'
    ;;
esac
MOCK
  chmod +x "$bin_dir/docker"

  cat >"$bin_dir/sleep" <<'MOCK'
#!/usr/bin/env bash
set -euo pipefail
printf '%s\n' "$1" >>"$MOCK_SLEEP_LOG"
MOCK
  chmod +x "$bin_dir/sleep"
}

setup_case() {
  local case_root="$test_root/$1"
  mkdir -p "$case_root/state"
  make_mock_bin "$case_root/bin"
  : >"$case_root/state/docker.log"
  : >"$case_root/state/sleep.log"
  printf '%s\n' "$case_root"
}

run_wait() {
  local case_root=$1
  local mode=$2
  (
    export PATH="$case_root/bin:$PATH"
    export MOCK_STATE_DIR="$case_root/state"
    export MOCK_DOCKER_LOG="$case_root/state/docker.log"
    export MOCK_SLEEP_LOG="$case_root/state/sleep.log"
    export MOCK_CONTAINER="$container"
    export MOCK_EXPECTED_IMAGE="$expected_image"
    export MOCK_WRONG_IMAGE="$wrong_image"
    export MOCK_MODE="$mode"
    docker_cli() {
      docker "$@"
    }
    wait_for_bot_healthy "$container" "$expected_image"
  )
}

run_wait_for_service() {
  local case_root=$1
  local mode=$2
  local service=$3
  (
    export PATH="$case_root/bin:$PATH"
    export MOCK_STATE_DIR="$case_root/state"
    export MOCK_DOCKER_LOG="$case_root/state/docker.log"
    export MOCK_SLEEP_LOG="$case_root/state/sleep.log"
    export MOCK_CONTAINER="$container"
    export MOCK_EXPECTED_IMAGE="$expected_image"
    export MOCK_WRONG_IMAGE="$wrong_image"
    export MOCK_MODE="$mode"
    docker_cli() {
      docker "$@"
    }
    wait_for_service_healthy "$service" "$container" "$expected_image"
  )
}

run_wait_for_restored() {
  local case_root=$1
  local mode=$2
  (
    export PATH="$case_root/bin:$PATH"
    export MOCK_STATE_DIR="$case_root/state"
    export MOCK_DOCKER_LOG="$case_root/state/docker.log"
    export MOCK_SLEEP_LOG="$case_root/state/sleep.log"
    export MOCK_CONTAINER="$container"
    export MOCK_EXPECTED_IMAGE="$expected_image"
    export MOCK_WRONG_IMAGE="$wrong_image"
    export MOCK_MODE="$mode"
    docker_cli() {
      docker "$@"
    }
    wait_for_restored_bot "$container" "$expected_image"
  )
}

sleep_log_values() {
  local sleep_log=$1
  awk 'NR > 1 { printf "," } { printf "%s", $0 }' "$sleep_log"
}

run_healthy_case() {
  local case_root
  case_root=$(setup_case healthy)
  run_wait "$case_root" healthy_after_2 || fail 'container that becomes healthy was rejected'
  [[ $(sleep_log_values "$case_root/state/sleep.log") == '10,10,35' ]] ||
    fail "unexpected waits while becoming healthy: $(sleep_log_values "$case_root/state/sleep.log")"
  grep -Fq "inspect -f {{.State.Health.Status}} $container" "$case_root/state/docker.log" ||
    fail 'health status was not inspected'
}

run_timeout_case() {
  local case_root
  case_root=$(setup_case timeout)
  if run_wait "$case_root" timeout 2>"$case_root/stderr"; then
    fail 'container that never becomes healthy was accepted'
  fi
  [[ $(wc -l <"$case_root/state/sleep.log") -eq 24 ]] ||
    fail "expected 24 poll waits, found $(wc -l <"$case_root/state/sleep.log")"
  awk '$1 != 10 { exit 1 }' "$case_root/state/sleep.log" ||
    fail 'timeout case waited with an unexpected interval'
  grep -Fq 'within 240s' "$case_root/stderr" || fail 'timeout message did not report the limit'
}

run_stop_case() {
  local case_root
  case_root=$(setup_case stop)
  if run_wait "$case_root" stop 2>"$case_root/stderr"; then
    fail 'container that stopped was accepted'
  fi
  [[ $(sleep_log_values "$case_root/state/sleep.log") == '10' ]] ||
    fail 'stopped container waited for the health timeout'
  grep -Fq 'not running' "$case_root/stderr" || fail 'stopped container failure was not reported'
}

run_restart_case() {
  local case_root
  case_root=$(setup_case restart)
  if run_wait "$case_root" restart 2>"$case_root/stderr"; then
    fail 'container that restarted was accepted'
  fi
  [[ $(sleep_log_values "$case_root/state/sleep.log") == '10' ]] ||
    fail 'restarted container waited for the health timeout'
  grep -Fq 'RestartCount' "$case_root/stderr" || fail 'restarted container failure was not reported'
}

run_wrong_image_case() {
  local case_root
  case_root=$(setup_case wrong-image)
  if run_wait "$case_root" wrong_image 2>"$case_root/stderr"; then
    fail 'container running another image was accepted'
  fi
  [[ ! -s $case_root/state/sleep.log ]] || fail 'wrong image waited instead of failing immediately'
  grep -Fq "$wrong_image" "$case_root/stderr" || fail 'wrong image failure did not report the image'
}

run_unstable_case() {
  local case_root
  case_root=$(setup_case unstable)
  if run_wait "$case_root" unstable 2>"$case_root/stderr"; then
    fail 'container that became unhealthy after the stability wait was accepted'
  fi
  [[ $(sleep_log_values "$case_root/state/sleep.log") == '35' ]] ||
    fail 'healthy container was not checked again after the stability wait'
  grep -Fq 'no longer healthy' "$case_root/stderr" || fail 'unstable container failure was not reported'
}

run_restart_after_healthy_case() {
  local case_root
  case_root=$(setup_case restart-after-healthy)
  if run_wait "$case_root" restart_after_healthy 2>"$case_root/stderr"; then
    fail 'container that restarted after becoming healthy was accepted'
  fi
  [[ $(sleep_log_values "$case_root/state/sleep.log") == '35' ]] ||
    fail 'restarted container was not checked again after the stability wait'
  grep -Fq 'RestartCount' "$case_root/stderr" || fail 'restart after healthy failure was not reported'
}

run_named_service_failure_case() {
  local case_root
  case_root=$(setup_case named-service)
  if run_wait_for_service "$case_root" wrong_image "japanese-worker" 2>"$case_root/stderr"; then
    fail 'named service running another image was accepted'
  fi
  [[ ! -s $case_root/state/sleep.log ]] || fail 'named service wrong image waited instead of failing immediately'
  grep -Fq "japanese-worker container uses image $wrong_image" "$case_root/stderr" ||
    fail 'named service failure did not use the service name'
}

run_named_service_healthy_case() {
  local case_root
  case_root=$(setup_case named-service-healthy)
  run_wait_for_service "$case_root" healthy_after_2 "japanese-worker" ||
    fail 'named service container that becomes healthy was rejected'
  [[ $(sleep_log_values "$case_root/state/sleep.log") == '10,10,35' ]] ||
    fail "unexpected waits for named service: $(sleep_log_values "$case_root/state/sleep.log")"
}

run_restored_timeout_case() {
  local case_root
  case_root=$(setup_case restored-timeout)
  if run_wait_for_restored "$case_root" timeout 2>"$case_root/stderr"; then
    fail 'restored container that never becomes healthy was accepted'
  fi
  [[ $(wc -l <"$case_root/state/sleep.log") -eq 42 ]] ||
    fail "expected 42 poll waits for restored bot, found $(wc -l <"$case_root/state/sleep.log")"
  awk '$1 != 10 { exit 1 }' "$case_root/state/sleep.log" ||
    fail 'restored timeout case waited with an unexpected interval'
  grep -Fq 'within 420s' "$case_root/stderr" ||
    fail 'restored timeout message did not report the limit'
}

run_healthy_case
run_timeout_case
run_restored_timeout_case
run_stop_case
run_restart_case
run_wrong_image_case
run_unstable_case
run_restart_after_healthy_case
run_named_service_failure_case
run_named_service_healthy_case
printf 'deploy bot health tests passed\n'
