#!/usr/bin/env bash
set -euo pipefail

repo_root=$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)
subject_health="$repo_root/scripts/deploy-bot-health.sh"
subject="$repo_root/scripts/deploy-bot-release.sh"
test_root=$(mktemp -d)
trap 'rm -rf -- "$test_root"' EXIT

new_commit=2222222222222222222222222222222222222222
old_commit=1111111111111111111111111111111111111111
new_image="ghcr.io/ciellllllllll/l4discord_bot:$new_commit"
new_worker_image="ghcr.io/ciellllllllll/l4discord_bot-japanese-worker:$new_commit"
new_media_worker_image="ghcr.io/ciellllllllll/l4discord_bot-media-worker:$new_commit"
old_image="ghcr.io/ciellllllllll/l4discord_bot:$old_commit"
old_worker_image="ghcr.io/ciellllllllll/l4discord_bot-japanese-worker:$old_commit"
old_media_worker_image="ghcr.io/ciellllllllll/l4discord_bot-media-worker:$old_commit"
test_backup_path=/opt/L4_DiscordBot/.deploy-db-backups/pre-deploy-test.dump
new_image_env=$'BOT_IMAGE='"$new_image"$'\nJAPANESE_WORKER_IMAGE='"$new_worker_image"$'\nMEDIA_WORKER_IMAGE='"$new_media_worker_image"
old_image_env=$'BOT_IMAGE='"$old_image"$'\nJAPANESE_WORKER_IMAGE='"$old_worker_image"$'\nMEDIA_WORKER_IMAGE='"$old_media_worker_image"

fail() {
  printf 'FAIL: %s\n' "$1" >&2
  exit 1
}

# shellcheck source=scripts/deploy-bot-health.sh
source "$subject_health"
# shellcheck source=scripts/deploy-bot-release.sh
source "$subject"

make_mock_bin() {
  local bin_dir=$1
  mkdir -p "$bin_dir"

  cat >"$bin_dir/git" <<'MOCK'
#!/usr/bin/env bash
set -euo pipefail
printf '%s\n' "$*" >>"${MOCK_GIT_LOG:?}"
if [[ ${1:-} == cat-file ]]; then
  if [[ ${MOCK_GIT_CAT_FILE_FAIL:-0} == 1 ]]; then
    exit 1
  fi
  exit 0
fi
if [[ ${1:-} == checkout ]]; then
  commit=new
  for arg in "$@"; do
    if [[ $arg == "$MOCK_OLD_COMMIT" ]]; then
      commit=old
    fi
  done
  printf '%s\n' "$commit" >"${MOCK_STATE_DIR:?}/compose_commit"
fi
exit 0
MOCK
  chmod +x "$bin_dir/git"

  cat >"$bin_dir/sleep" <<'MOCK'
#!/usr/bin/env bash
set -euo pipefail
printf '%s\n' "$1" >>"${MOCK_SLEEP_LOG:?}"
MOCK
  chmod +x "$bin_dir/sleep"

  cat >"$bin_dir/docker" <<'MOCK'
#!/usr/bin/env bash
set -euo pipefail
printf '%s\n' "$*" >>"${MOCK_DOCKER_LOG:?}"
state_dir=${MOCK_STATE_DIR:?}

is_new_image() {
  local image=$1
  [[ $image == "$MOCK_NEW_IMAGE" || $image == "$MOCK_NEW_WORKER_IMAGE" || $image == "$MOCK_NEW_MEDIA_WORKER_IMAGE" ]]
}

state_key() {
  local service=$1
  printf '%s' "${service//-/_}"
}

set_service_state() {
  local service=$1
  local container=$2
  local image=$3
  local key
  key=$(state_key "$service")
  printf '%s\n' "$container" >"$state_dir/${key}_container"
  printf '%s\n' "$image" >"$state_dir/${key}_image"
}

if [[ ${1:-} == compose ]]; then
  shift
  printf 'BOT_IMAGE=%s JAPANESE_WORKER_IMAGE=%s MEDIA_WORKER_IMAGE=%s compose %s\n' \
    "${BOT_IMAGE:-}" "${JAPANESE_WORKER_IMAGE:-}" "${MEDIA_WORKER_IMAGE:-}" "$*" >>"${MOCK_COMPOSE_LOG:?}"
  case "$*" in
    'up -d --no-deps --force-recreate japanese-worker media-worker bot')
      if is_new_image "${BOT_IMAGE:-}"; then
        if [[ ${MOCK_MODE:-} == compose_up_fail ]]; then
          exit 1
        fi
        set_service_state japanese-worker new-japanese-worker "$JAPANESE_WORKER_IMAGE"
        set_service_state media-worker new-media-worker "$MEDIA_WORKER_IMAGE"
        set_service_state bot new-bot "$BOT_IMAGE"
      else
        if [[ ${MOCK_MODE:-} == rollback_compose_up_fail ]]; then
          exit 1
        fi
        set_service_state japanese-worker old-japanese-worker "$JAPANESE_WORKER_IMAGE"
        set_service_state media-worker old-media-worker "$MEDIA_WORKER_IMAGE"
        set_service_state bot old-bot "$BOT_IMAGE"
      fi
      exit 0
      ;;
    'up -d --no-deps --force-recreate japanese-worker')
      if [[ ${MOCK_MODE:-} == rollback_compose_up_fail ]]; then
        exit 1
      fi
      set_service_state japanese-worker old-japanese-worker "$JAPANESE_WORKER_IMAGE"
      exit 0
      ;;
    'up -d --no-deps --force-recreate media-worker')
      if [[ ${MOCK_MODE:-} == rollback_compose_up_fail ]]; then
        exit 1
      fi
      set_service_state media-worker old-media-worker "$MEDIA_WORKER_IMAGE"
      exit 0
      ;;
    'up -d --no-deps --force-recreate bot')
      if is_new_image "${BOT_IMAGE:-}"; then
        set_service_state bot new-bot "$BOT_IMAGE"
      else
        if [[ ${MOCK_MODE:-} == rollback_compose_up_fail ]]; then
          exit 1
        fi
        set_service_state bot old-bot "$BOT_IMAGE"
      fi
      exit 0
      ;;
    'ps -q bot'|'ps -q japanese-worker'|'ps -q media-worker')
      service=${3:-}
      key=$(state_key "$service")
      if [[ -f $state_dir/${key}_container ]]; then
        cat "$state_dir/${key}_container"
      fi
      exit 0
      ;;
    'config --services')
      if [[ ${MOCK_COMPOSE_CONFIG_FAIL:-0} == 1 ]]; then
        exit 1
      fi
      if [[ $(cat "$state_dir/compose_commit" 2>/dev/null || true) == old ]]; then
        case "${MOCK_OLD_COMPOSE_WORKERS:-both}" in
          none)
            printf 'postgres\nbot\n'
            ;;
          japanese)
            printf 'postgres\njapanese-worker\nbot\n'
            ;;
          *)
            printf 'postgres\njapanese-worker\nmedia-worker\nbot\n'
            ;;
        esac
      else
        printf 'postgres\njapanese-worker\nmedia-worker\nbot\n'
      fi
      exit 0
      ;;
    ps)
      if [[ ${MOCK_MODE:-} == compose_ps_fail ]]; then
        exit 1
      fi
      printf 'NAME   IMAGE\nbot    test\n'
      exit 0
      ;;
  esac
  exit 64
fi

if [[ ${1:-} == ps ]]; then
  for service in japanese-worker media-worker bot; do
    if [[ "$*" == *"com.docker.compose.service=$service"* ]]; then
      key=$(state_key "$service")
      if [[ -f $state_dir/${key}_container ]]; then
        cat "$state_dir/${key}_container"
      fi
    fi
  done
  exit 0
fi

if [[ ${1:-} == stop || ${1:-} == rm ]]; then
  container=${!#}
  for service in japanese-worker media-worker bot; do
    key=$(state_key "$service")
    if [[ -f $state_dir/${key}_container && $(cat "$state_dir/${key}_container") == "$container" ]]; then
      rm -f "$state_dir/${key}_container" "$state_dir/${key}_image"
    fi
  done
  exit 0
fi

if [[ ${1:-} == inspect ]]; then
  [[ ${2:-} == -f ]] || exit 64
  format=${3:-}
  container=${4:-}
  container_kind=
  image=
  for service in japanese-worker media-worker bot; do
    key=$(state_key "$service")
    if [[ -f $state_dir/${key}_container && $(cat "$state_dir/${key}_container") == "$container" ]]; then
      container_kind=$service
      image=$(cat "$state_dir/${key}_image")
    fi
  done
  if [[ -z $container_kind ]]; then
    exit 1
  fi
  is_new=false
  if is_new_image "$image"; then
    is_new=true
  fi
  case "$format" in
    '{{.State.Status}}')
      exit_mode=
      if [[ $is_new == true ]]; then
        if [[ $container_kind == bot && ( ${MOCK_MODE:-} == new_exited || ${MOCK_MODE:-} == rollback_compose_up_fail ) ]]; then
          exit_mode=1
        elif [[ $container_kind == japanese-worker && ${MOCK_MODE:-} == new_worker_exited ]]; then
          exit_mode=1
        elif [[ $container_kind == media-worker && ${MOCK_MODE:-} == new_media_worker_exited ]]; then
          exit_mode=1
        fi
      else
        if [[ $container_kind == bot && ${MOCK_MODE:-} == rollback_exited ]]; then
          exit_mode=1
        elif [[ $container_kind == japanese-worker && ${MOCK_MODE:-} == rollback_worker_exited ]]; then
          exit_mode=1
        elif [[ $container_kind == media-worker && ${MOCK_MODE:-} == rollback_media_worker_exited ]]; then
          exit_mode=1
        fi
      fi
      if [[ -n $exit_mode ]]; then
        printf 'exited\n'
      else
        printf 'running\n'
      fi
      ;;
    '{{.RestartCount}}')
      printf '0\n'
      ;;
    '{{.Config.Image}}')
      printf '%s\n' "$image"
      ;;
    '{{.State.Health.Status}}')
      if [[ $is_new == true ]]; then
        if [[ $container_kind == bot && ( ${MOCK_MODE:-} == new_exited || ${MOCK_MODE:-} == rollback_compose_up_fail ) ]]; then
          printf 'unhealthy\n'
        elif [[ $container_kind == japanese-worker && ${MOCK_MODE:-} == new_worker_exited ]]; then
          printf 'unhealthy\n'
        elif [[ $container_kind == media-worker && ${MOCK_MODE:-} == new_media_worker_exited ]]; then
          printf 'unhealthy\n'
        else
          printf 'healthy\n'
        fi
      elif [[ $container_kind == japanese-worker || $container_kind == media-worker ]]; then
        printf 'healthy\n'
      elif [[ ${MOCK_MODE:-} == old_with_healthcheck ]]; then
        printf 'healthy\n'
      else
        exit 1
      fi
      ;;
    '{{if .State.Health}}{{.State.Health.Status}}{{else}}none{{end}}')
      if [[ $is_new == true ]]; then
        printf 'healthy\n'
      elif [[ $container_kind == japanese-worker || $container_kind == media-worker ]]; then
        printf 'healthy\n'
      elif [[ ${MOCK_MODE:-} == old_with_healthcheck && $container_kind == bot ]]; then
        printf 'healthy\n'
      else
        printf 'none\n'
      fi
      ;;
    *)
      exit 64
      ;;
  esac
  exit 0
fi

if [[ ${1:-} == logs ]]; then
  printf 'container log line\n'
  exit 0
fi

if [[ ${1:-} == image ]] && [[ ${2:-} == inspect ]]; then
  image=${3:-}
  if [[ $image == "$MOCK_OLD_IMAGE" && ! -f $state_dir/old_bot_image_present ]]; then
    exit 1
  fi
  if [[ $image == "$MOCK_OLD_WORKER_IMAGE" && ! -f $state_dir/old_japanese_worker_image_present ]]; then
    exit 1
  fi
  if [[ $image == "$MOCK_OLD_MEDIA_WORKER_IMAGE" && ! -f $state_dir/old_media_worker_image_present ]]; then
    exit 1
  fi
  exit 0
fi

if [[ ${1:-} == pull ]]; then
  if [[ ${MOCK_PULL_FAIL:-0} == 1 ]]; then
    exit 1
  fi
  if [[ -n ${MOCK_PULL_FAIL_IMAGE:-} && ${2:-} == "$MOCK_PULL_FAIL_IMAGE" ]]; then
    exit 1
  fi
  if [[ ${2:-} == "$MOCK_OLD_IMAGE" ]]; then
    touch "$state_dir/old_bot_image_present"
  fi
  if [[ ${2:-} == "$MOCK_OLD_WORKER_IMAGE" ]]; then
    touch "$state_dir/old_japanese_worker_image_present"
  fi
  if [[ ${2:-} == "$MOCK_OLD_MEDIA_WORKER_IMAGE" ]]; then
    touch "$state_dir/old_media_worker_image_present"
  fi
  exit 0
fi

exit 64
MOCK
  chmod +x "$bin_dir/docker"
}

setup_case() {
  local case_root="$test_root/$1"
  mkdir -p "$case_root/state"
  make_mock_bin "$case_root/bin"
  : >"$case_root/docker.log"
  : >"$case_root/compose.log"
  : >"$case_root/git.log"
  : >"$case_root/sleep.log"
  touch "$case_root/state/old_bot_image_present"
  touch "$case_root/state/old_japanese_worker_image_present"
  touch "$case_root/state/old_media_worker_image_present"
  printf '%s\n' "$new_image_env" >"$case_root/image.env"
  printf '%s\n' "$case_root"
}

setup_mock_env() {
  local case_root=$1
  local mode=$2
  export PATH="$case_root/bin:$PATH"
  export MOCK_STATE_DIR="$case_root/state"
  export MOCK_DOCKER_LOG="$case_root/docker.log"
  export MOCK_COMPOSE_LOG="$case_root/compose.log"
  export MOCK_GIT_LOG="$case_root/git.log"
  export MOCK_SLEEP_LOG="$case_root/sleep.log"
  export MOCK_NEW_IMAGE="$new_image"
  export MOCK_NEW_WORKER_IMAGE="$new_worker_image"
  export MOCK_NEW_MEDIA_WORKER_IMAGE="$new_media_worker_image"
  export MOCK_OLD_IMAGE="$old_image"
  export MOCK_OLD_WORKER_IMAGE="$old_worker_image"
  export MOCK_OLD_MEDIA_WORKER_IMAGE="$old_media_worker_image"
  export MOCK_OLD_COMMIT="$old_commit"
  export MOCK_OLD_COMPOSE_WORKERS="${MOCK_OLD_COMPOSE_WORKERS:-both}"
  export MOCK_MODE="$mode"
  export MOCK_GIT_CAT_FILE_FAIL="${MOCK_GIT_CAT_FILE_FAIL:-0}"
  export MOCK_PULL_FAIL="${MOCK_PULL_FAIL:-0}"
  export MOCK_PULL_FAIL_IMAGE="${MOCK_PULL_FAIL_IMAGE:-}"
  export MOCK_COMPOSE_CONFIG_FAIL="${MOCK_COMPOSE_CONFIG_FAIL:-0}"
  image_env="$case_root/image.env"
  docker_cli() {
    docker "$@"
  }
  compose() {
    local bot_image=
    local japanese_worker_image=
    local media_worker_image=
    if [[ -f $image_env ]]; then
      bot_image=$(sed -n 's/^BOT_IMAGE=//p' "$image_env" | tail -n 1)
      japanese_worker_image=$(sed -n 's/^JAPANESE_WORKER_IMAGE=//p' "$image_env" | tail -n 1)
      media_worker_image=$(sed -n 's/^MEDIA_WORKER_IMAGE=//p' "$image_env" | tail -n 1)
    fi
    # 新しい docker-compose.yml は3つのイメージ変数を必須にする。
    if [[ -z $japanese_worker_image || -z $media_worker_image ]]; then
      echo 'JAPANESE_WORKER_IMAGE and MEDIA_WORKER_IMAGE are required' >&2
      return 1
    fi
    BOT_IMAGE="$bot_image" JAPANESE_WORKER_IMAGE="$japanese_worker_image" MEDIA_WORKER_IMAGE="$media_worker_image" docker compose "$@"
  }
  run_git() {
    git "$@"
  }
}

run_deploy() {
  local case_root=$1
  local mode=$2
  local previous_image=$3
  (
    setup_mock_env "$case_root" "$mode"
    deploy_bot_release \
      "$new_image" \
      "$new_worker_image" \
      "$new_media_worker_image" \
      "$previous_image" \
      "$test_backup_path" \
      >"$case_root/stdout"
  )
}

run_capture() {
  local case_root=$1
  (
    setup_mock_env "$case_root" healthy
    capture_previous_bot_image
  )
}

run_initial_migration_capture_case() {
  local case_root
  local previous_image
  case_root=$(setup_case initial-migration-capture)
  # 旧単一 Bot 版の .deploy-bot-image.env には BOT_IMAGE しか無い。
  printf 'BOT_IMAGE=%s\n' "$old_image" >"$case_root/image.env"
  printf 'old-bot\n' >"$case_root/state/bot_container"
  printf '%s\n' "$old_image" >"$case_root/state/bot_image"

  previous_image=$(run_capture "$case_root") ||
    fail 'could not capture the running container image from an old image env'
  [[ $previous_image == "$old_image" ]] ||
    fail "captured image $previous_image instead of the running container image"
  [[ ! -s $case_root/compose.log ]] ||
    fail 'capturing the previous image used compose when worker variables were missing'
  grep -Fq "ps -q --filter label=com.docker.compose.project=l4discord --filter label=com.docker.compose.service=bot --filter label=com.docker.compose.oneoff=False" \
    "$case_root/docker.log" ||
    fail 'capturing the previous image did not exclude compose oneoff containers'
}

run_capture_multiple_containers_case() {
  local case_root
  case_root=$(setup_case capture-multiple-containers)
  printf 'old-bot-1\nold-bot-2\n' >"$case_root/state/bot_container"
  printf '%s\n' "$old_image" >"$case_root/state/bot_image"

  if run_capture "$case_root" >"$case_root/stdout" 2>"$case_root/stderr"; then
    fail 'capturing the previous image succeeded with multiple bot containers'
  fi
  grep -Fq 'multiple running bot containers' "$case_root/stderr" ||
    fail 'multiple bot containers were not reported'
  if grep -Fq 'inspect -f' "$case_root/docker.log"; then
    fail 'capturing the previous image inspected multiple containers at once'
  fi
}

sleep_log_values() {
  local sleep_log=$1
  awk 'NR > 1 { printf "," } { printf "%s", $0 }' "$sleep_log"
}

run_success_case() {
  local case_root
  case_root=$(setup_case success)
  if ! run_deploy "$case_root" healthy "$old_image" 2>"$case_root/stderr"; then
    fail 'successful deployment was reported as failed'
  fi
  [[ ! -s $case_root/git.log ]] || fail 'successful deployment ran rollback git commands'
  [[ $(grep -c 'compose up' "$case_root/compose.log") -eq 1 ]] ||
    fail 'successful deployment did not start the new release exactly once'
  grep -Fq "BOT_IMAGE=$new_image JAPANESE_WORKER_IMAGE=$new_worker_image MEDIA_WORKER_IMAGE=$new_media_worker_image compose up -d --no-deps --force-recreate japanese-worker media-worker bot" \
    "$case_root/compose.log" ||
    fail 'successful deployment did not start japanese-worker, media-worker, and bot with the new images'
  [[ $(cat "$case_root/image.env") == "$new_image_env" ]] ||
    fail 'successful deployment changed .deploy-bot-image.env'
  [[ $(sleep_log_values "$case_root/sleep.log") == '35,35,35' ]] ||
    fail "unexpected wait during successful deployment: $(sleep_log_values "$case_root/sleep.log")"
}

run_compose_ps_failure_case() {
  local case_root
  case_root=$(setup_case compose-ps-failure)
  if ! run_deploy "$case_root" compose_ps_fail "$old_image" 2>"$case_root/stderr"; then
    fail 'healthy deployment was reported as failed when compose ps failed'
  fi
  [[ ! -s $case_root/git.log ]] || fail 'compose ps failure rolled back a healthy deployment'
  [[ $(grep -c 'compose up' "$case_root/compose.log") -eq 1 ]] ||
    fail 'compose ps failure started another release'
  grep -Fq 'Failed to show compose status after deployment' "$case_root/stderr" ||
    fail 'compose ps failure was not reported'
}

run_rollback_case() {
  local case_root
  case_root=$(setup_case rollback)
  if run_deploy "$case_root" new_exited "$old_image" 2>"$case_root/stderr"; then
    fail 'failed deployment was reported as successful'
  fi
  grep -Fq "checkout --force --detach $old_commit" "$case_root/git.log" ||
    fail 'rollback did not check out the previous commit'
  if grep -Fq 'rev-parse' "$case_root/git.log"; then
    fail 'rollback used HEAD instead of the image tag commit'
  fi
  [[ $(cat "$case_root/image.env") == "$old_image_env" ]] ||
    fail 'rollback did not restore all three images in .deploy-bot-image.env'
  [[ $(grep -c 'compose up' "$case_root/compose.log") -eq 4 ]] ||
    fail 'rollback did not start the previous bot and both workers separately after the new release'
  grep -Fq "BOT_IMAGE=$old_image JAPANESE_WORKER_IMAGE=$old_worker_image MEDIA_WORKER_IMAGE=$old_media_worker_image compose up -d --no-deps --force-recreate bot" \
    "$case_root/compose.log" ||
    fail 'rollback did not start the previous bot image'
  grep -Fq "BOT_IMAGE=$old_image JAPANESE_WORKER_IMAGE=$old_worker_image MEDIA_WORKER_IMAGE=$old_media_worker_image compose up -d --no-deps --force-recreate japanese-worker" \
    "$case_root/compose.log" ||
    fail 'rollback did not start the previous japanese-worker image'
  grep -Fq "BOT_IMAGE=$old_image JAPANESE_WORKER_IMAGE=$old_worker_image MEDIA_WORKER_IMAGE=$old_media_worker_image compose up -d --no-deps --force-recreate media-worker" \
    "$case_root/compose.log" ||
    fail 'rollback did not start the previous media-worker image'
  if grep -Fq "pull $old_image" "$case_root/docker.log"; then
    fail 'rollback pulled an image that was already present'
  fi
  if grep -Fq "pull $old_worker_image" "$case_root/docker.log"; then
    fail 'rollback pulled a japanese-worker image that was already present'
  fi
  if grep -Fq "pull $old_media_worker_image" "$case_root/docker.log"; then
    fail 'rollback pulled a media-worker image that was already present'
  fi
  [[ $(sleep_log_values "$case_root/sleep.log") == '35,35,35,35,35' ]] ||
    fail "rollback did not wait before confirming all previous containers: $(sleep_log_values "$case_root/sleep.log")"
  grep -Fq "$test_backup_path" "$case_root/stderr" ||
    fail 'failed deployment did not report the database backup location'
  grep -Fq 'Rolled back the bot' "$case_root/stderr" ||
    fail 'successful rollback was not reported'
}

run_worker_health_failure_case() {
  local case_root
  case_root=$(setup_case worker-health-failure)
  if run_deploy "$case_root" new_worker_exited "$old_image" 2>"$case_root/stderr"; then
    fail 'failed japanese-worker deployment was reported as successful'
  fi
  grep -Fq "checkout --force --detach $old_commit" "$case_root/git.log" ||
    fail 'japanese-worker failure did not trigger rollback'
  [[ $(cat "$case_root/image.env") == "$old_image_env" ]] ||
    fail 'japanese-worker failure did not restore all three images'
  grep -Fq "compose up -d --no-deps --force-recreate japanese-worker media-worker bot" "$case_root/compose.log" ||
    fail 'japanese-worker failure did not start the new release'
  grep -Fq "BOT_IMAGE=$old_image JAPANESE_WORKER_IMAGE=$old_worker_image MEDIA_WORKER_IMAGE=$old_media_worker_image compose up -d --no-deps --force-recreate bot" \
    "$case_root/compose.log" ||
    fail 'japanese-worker failure did not roll back the bot'
  grep -Fq "BOT_IMAGE=$old_image JAPANESE_WORKER_IMAGE=$old_worker_image MEDIA_WORKER_IMAGE=$old_media_worker_image compose up -d --no-deps --force-recreate japanese-worker" \
    "$case_root/compose.log" ||
    fail 'japanese-worker failure did not roll back japanese-worker'
  grep -Fq "BOT_IMAGE=$old_image JAPANESE_WORKER_IMAGE=$old_worker_image MEDIA_WORKER_IMAGE=$old_media_worker_image compose up -d --no-deps --force-recreate media-worker" \
    "$case_root/compose.log" ||
    fail 'japanese-worker failure did not roll back media-worker'
  grep -Fq 'Rolled back the bot' "$case_root/stderr" ||
    fail 'rollback after japanese-worker failure was not reported'
}

run_media_worker_health_failure_case() {
  local case_root
  case_root=$(setup_case media-worker-health-failure)
  if run_deploy "$case_root" new_media_worker_exited "$old_image" 2>"$case_root/stderr"; then
    fail 'failed media-worker deployment was reported as successful'
  fi
  grep -Fq "checkout --force --detach $old_commit" "$case_root/git.log" ||
    fail 'media-worker failure did not trigger rollback'
  [[ $(cat "$case_root/image.env") == "$old_image_env" ]] ||
    fail 'media-worker failure did not restore all three images'
  [[ $(grep -c 'compose up' "$case_root/compose.log") -eq 4 ]] ||
    fail 'media-worker failure did not roll back all three services'
  grep -Fq "BOT_IMAGE=$old_image JAPANESE_WORKER_IMAGE=$old_worker_image MEDIA_WORKER_IMAGE=$old_media_worker_image compose up -d --no-deps --force-recreate bot" \
    "$case_root/compose.log" ||
    fail 'media-worker failure did not roll back the bot'
  grep -Fq "BOT_IMAGE=$old_image JAPANESE_WORKER_IMAGE=$old_worker_image MEDIA_WORKER_IMAGE=$old_media_worker_image compose up -d --no-deps --force-recreate japanese-worker" \
    "$case_root/compose.log" ||
    fail 'media-worker failure did not roll back japanese-worker'
  grep -Fq "BOT_IMAGE=$old_image JAPANESE_WORKER_IMAGE=$old_worker_image MEDIA_WORKER_IMAGE=$old_media_worker_image compose up -d --no-deps --force-recreate media-worker" \
    "$case_root/compose.log" ||
    fail 'media-worker failure did not roll back media-worker'
  grep -Fq 'media-worker container is not running' "$case_root/stderr" ||
    fail 'media-worker health failure was not reported'
  grep -Fq 'Rolled back the bot' "$case_root/stderr" ||
    fail 'rollback after media-worker failure was not reported'
}

run_two_service_rollback_case() {
  local case_root
  case_root=$(setup_case two-service-rollback)
  if MOCK_OLD_COMPOSE_WORKERS=japanese \
    run_deploy "$case_root" new_media_worker_exited "$old_image" 2>"$case_root/stderr"; then
    fail 'failed deployment with two-service rollback target was reported as successful'
  fi
  grep -Fq "checkout --force --detach $old_commit" "$case_root/git.log" ||
    fail 'two-service rollback did not check out the previous commit'
  grep -Fq 'stop new-media-worker' "$case_root/docker.log" ||
    fail 'two-service rollback did not stop the media-worker container'
  grep -Fq 'rm -f new-media-worker' "$case_root/docker.log" ||
    fail 'two-service rollback did not remove the media-worker container'
  [[ ! -f $case_root/state/media_worker_container ]] ||
    fail 'two-service rollback left the media-worker container behind'
  if grep -Eq 'compose up -d --no-deps --force-recreate media-worker$' "$case_root/compose.log"; then
    fail 'two-service rollback tried to start a media-worker service that the previous compose does not define'
  fi
  grep -Fq "BOT_IMAGE=$old_image JAPANESE_WORKER_IMAGE=$old_worker_image MEDIA_WORKER_IMAGE=$old_media_worker_image compose up -d --no-deps --force-recreate bot" \
    "$case_root/compose.log" ||
    fail 'two-service rollback did not start the previous bot image'
  grep -Fq "BOT_IMAGE=$old_image JAPANESE_WORKER_IMAGE=$old_worker_image MEDIA_WORKER_IMAGE=$old_media_worker_image compose up -d --no-deps --force-recreate japanese-worker" \
    "$case_root/compose.log" ||
    fail 'two-service rollback did not start the previous japanese-worker image'
  if grep -Fq "pull $old_media_worker_image" "$case_root/docker.log"; then
    fail 'two-service rollback pulled a media-worker image that is not used'
  fi
  [[ $(cat "$case_root/state/bot_image") == "$old_image" ]] ||
    fail 'two-service rollback did not restore the old bot container'
  [[ $(cat "$case_root/image.env") == "$old_image_env" ]] ||
    fail 'two-service rollback did not write all image entries'
  grep -Fq 'Rolled back the bot' "$case_root/stderr" ||
    fail 'two-service rollback was not reported'
}

run_old_single_bot_rollback_case() {
  local case_root
  case_root=$(setup_case old-single-bot-rollback)
  if MOCK_OLD_COMPOSE_WORKERS=none \
    run_deploy "$case_root" new_worker_exited "$old_image" 2>"$case_root/stderr"; then
    fail 'failed deployment with old single-bot rollback target was reported as successful'
  fi
  grep -Fq "checkout --force --detach $old_commit" "$case_root/git.log" ||
    fail 'old single-bot rollback did not check out the previous commit'
  for service in japanese-worker media-worker; do
    container="new-${service}"
    key=${service//-/_}
    grep -Fq "stop $container" "$case_root/docker.log" ||
      fail "old single-bot rollback did not stop the $service container"
    grep -Fq "rm -f $container" "$case_root/docker.log" ||
      fail "old single-bot rollback did not remove the $service container"
    [[ ! -f $case_root/state/${key}_container ]] ||
      fail "old single-bot rollback left the $service container behind"
  done
  if grep -Eq 'compose up -d --no-deps --force-recreate (japanese-worker|media-worker)$' "$case_root/compose.log"; then
    fail 'old single-bot rollback tried to start a worker service that the previous compose does not define'
  fi
  grep -Fq "BOT_IMAGE=$old_image JAPANESE_WORKER_IMAGE=$old_worker_image MEDIA_WORKER_IMAGE=$old_media_worker_image compose up -d --no-deps --force-recreate bot" \
    "$case_root/compose.log" ||
    fail 'old single-bot rollback did not start the previous bot image'
  if grep -Fq "pull $old_worker_image" "$case_root/docker.log"; then
    fail 'old single-bot rollback pulled a japanese-worker image that is not used'
  fi
  if grep -Fq "pull $old_media_worker_image" "$case_root/docker.log"; then
    fail 'old single-bot rollback pulled a media-worker image that is not used'
  fi
  [[ $(cat "$case_root/state/bot_image") == "$old_image" ]] ||
    fail 'old single-bot rollback did not restore the old bot container'
  [[ $(cat "$case_root/image.env") == "$old_image_env" ]] ||
    fail 'old single-bot rollback did not write all image entries'
  grep -Fq 'Rolled back the bot' "$case_root/stderr" ||
    fail 'old single-bot rollback was not reported'
}

run_mismatched_state_rollback_case() {
  local case_root
  local previous_image
  case_root=$(setup_case mismatched-state)
  # 前回の配備が途中で止まり、HEAD と .deploy-bot-image.env は新しい版を指している。
  # 動いているコンテナは前の版のまま。
  printf 'old-bot\n' >"$case_root/state/bot_container"
  printf '%s\n' "$old_image" >"$case_root/state/bot_image"
  printf 'old-japanese-worker\n' >"$case_root/state/japanese_worker_container"
  printf '%s\n' "$old_worker_image" >"$case_root/state/japanese_worker_image"
  printf 'old-media-worker\n' >"$case_root/state/media_worker_container"
  printf '%s\n' "$old_media_worker_image" >"$case_root/state/media_worker_image"
  printf '%s\n' "$new_image_env" >"$case_root/image.env"

  previous_image=$(run_capture "$case_root") ||
    fail 'could not capture the running container image'
  [[ $previous_image == "$old_image" ]] ||
    fail "captured image $previous_image instead of the running container image"

  if run_deploy "$case_root" new_exited "$previous_image" 2>"$case_root/stderr"; then
    fail 'failed deployment from mismatched state was reported as successful'
  fi
  grep -Fq "checkout --force --detach $old_commit" "$case_root/git.log" ||
    fail 'mismatched state did not check out the running container commit'
  if grep -Fq "checkout --force --detach ${new_image##*:}" "$case_root/git.log"; then
    fail 'mismatched state checked out the failed release commit instead of the running image commit'
  fi
  [[ $(cat "$case_root/image.env") == "$old_image_env" ]] ||
    fail 'mismatched state did not write all running container images to .deploy-bot-image.env'
  grep -Fq "BOT_IMAGE=$old_image JAPANESE_WORKER_IMAGE=$old_worker_image MEDIA_WORKER_IMAGE=$old_media_worker_image compose up -d --no-deps --force-recreate bot" \
    "$case_root/compose.log" ||
    fail 'mismatched state did not start the running bot container release'
  grep -Fq "BOT_IMAGE=$old_image JAPANESE_WORKER_IMAGE=$old_worker_image MEDIA_WORKER_IMAGE=$old_media_worker_image compose up -d --no-deps --force-recreate japanese-worker" \
    "$case_root/compose.log" ||
    fail 'mismatched state did not start the running japanese-worker release'
  grep -Fq "BOT_IMAGE=$old_image JAPANESE_WORKER_IMAGE=$old_worker_image MEDIA_WORKER_IMAGE=$old_media_worker_image compose up -d --no-deps --force-recreate media-worker" \
    "$case_root/compose.log" ||
    fail 'mismatched state did not start the running media-worker release'
  grep -Fq 'Rolled back the bot' "$case_root/stderr" ||
    fail 'rollback from mismatched state was not reported'
}

run_compose_up_failure_case() {
  local case_root
  case_root=$(setup_case compose-up-failure)
  if run_deploy "$case_root" compose_up_fail "$old_image" 2>"$case_root/stderr"; then
    fail 'compose up failure was reported as successful'
  fi
  grep -Fq "checkout --force --detach $old_commit" "$case_root/git.log" ||
    fail 'compose up failure did not trigger rollback'
  grep -Fq "BOT_IMAGE=$old_image JAPANESE_WORKER_IMAGE=$old_worker_image MEDIA_WORKER_IMAGE=$old_media_worker_image compose up -d --no-deps --force-recreate bot" \
    "$case_root/compose.log" ||
    fail 'compose up failure did not start the previous bot'
  grep -Fq "BOT_IMAGE=$old_image JAPANESE_WORKER_IMAGE=$old_worker_image MEDIA_WORKER_IMAGE=$old_media_worker_image compose up -d --no-deps --force-recreate japanese-worker" \
    "$case_root/compose.log" ||
    fail 'compose up failure did not start the previous japanese-worker'
  grep -Fq "BOT_IMAGE=$old_image JAPANESE_WORKER_IMAGE=$old_worker_image MEDIA_WORKER_IMAGE=$old_media_worker_image compose up -d --no-deps --force-recreate media-worker" \
    "$case_root/compose.log" ||
    fail 'compose up failure did not start the previous media-worker'
  [[ $(cat "$case_root/image.env") == "$old_image_env" ]] ||
    fail 'compose up failure did not restore all images in .deploy-bot-image.env'
  grep -Fq 'Rolled back the bot' "$case_root/stderr" ||
    fail 'compose up failure rollback was not reported'
}

run_unknown_image_case() {
  local case_root
  case_root=$(setup_case unknown-image)
  if run_deploy "$case_root" new_exited '' 2>"$case_root/stderr"; then
    fail 'failed deployment with unknown previous image was reported as successful'
  fi
  [[ ! -s $case_root/git.log ]] || fail 'unknown rollback target ran git commands'
  [[ $(grep -c 'compose up' "$case_root/compose.log") -eq 1 ]] ||
    fail 'unknown rollback target started another release'
  [[ $(cat "$case_root/image.env") == "$new_image_env" ]] ||
    fail 'unknown rollback target changed .deploy-bot-image.env'
  grep -Fq 'previous bot image is unknown' "$case_root/stderr" ||
    fail 'unknown rollback image was not reported'
}

run_unknown_commit_case() {
  local case_root
  case_root=$(setup_case unknown-commit)
  if MOCK_GIT_CAT_FILE_FAIL=1 \
    run_deploy "$case_root" new_exited "$old_image" 2>"$case_root/stderr"; then
    fail 'failed deployment with missing previous commit was reported as successful'
  fi
  if grep -Fq "checkout --force --detach $old_commit" "$case_root/git.log"; then
    fail 'missing previous commit was checked out'
  fi
  [[ $(grep -c 'compose up' "$case_root/compose.log") -eq 1 ]] ||
    fail 'missing previous commit started another release'
  grep -Fq 'is not in the repository' "$case_root/stderr" ||
    fail 'missing previous commit was not reported'
}

run_rollback_failure_case() {
  local case_root
  case_root=$(setup_case rollback-failure)
  if run_deploy "$case_root" rollback_compose_up_fail "$old_image" \
    2>"$case_root/stderr"; then
    fail 'failed rollback was reported as successful'
  fi
  grep -Fq 'manual recovery is required' "$case_root/stderr" ||
    fail 'rollback failure did not say manual recovery is required'
  grep -Fq 'To restore the previous release manually' "$case_root/stderr" ||
    fail 'rollback failure did not print manual steps'
  grep -Fq "$old_image" "$case_root/stderr" || fail 'manual steps omitted the previous bot image'
  grep -Fq "$old_worker_image" "$case_root/stderr" || fail 'manual steps omitted the previous japanese-worker image'
  grep -Fq "$old_media_worker_image" "$case_root/stderr" || fail 'manual steps omitted the previous media-worker image'
  grep -Fq "$old_commit" "$case_root/stderr" || fail 'manual steps omitted the previous commit'
  grep -Fq "$test_backup_path" "$case_root/stderr" ||
    fail 'rollback failure did not report the database backup location'
}

run_missing_old_image_pull_case() {
  local case_root
  case_root=$(setup_case pull-missing)
  rm -f "$case_root/state/old_bot_image_present"
  if run_deploy "$case_root" new_exited "$old_image" 2>"$case_root/stderr"; then
    fail 'failed deployment with missing previous image was reported as successful'
  fi
  grep -Fq "pull $old_image" "$case_root/docker.log" ||
    fail 'missing previous image was not pulled'
  grep -Fq "BOT_IMAGE=$old_image JAPANESE_WORKER_IMAGE=$old_worker_image MEDIA_WORKER_IMAGE=$old_media_worker_image compose up -d --no-deps --force-recreate bot" \
    "$case_root/compose.log" ||
    fail 'pulled previous bot image was not started'
  grep -Fq "compose up -d --no-deps --force-recreate media-worker" "$case_root/compose.log" ||
    fail 'pulled previous media-worker was not started'
  [[ -f $case_root/state/old_bot_image_present ]] ||
    fail 'missing previous image marker was not created by pull'
  grep -Fq 'Rolled back the bot' "$case_root/stderr" ||
    fail 'rollback after pull was not reported'
}

run_missing_old_worker_image_pull_case() {
  local case_root
  case_root=$(setup_case pull-missing-worker)
  rm -f "$case_root/state/old_japanese_worker_image_present"
  if run_deploy "$case_root" new_media_worker_exited "$old_image" 2>"$case_root/stderr"; then
    fail 'failed deployment with missing previous worker image was reported as successful'
  fi
  grep -Fq "pull $old_worker_image" "$case_root/docker.log" ||
    fail 'missing previous japanese-worker image was not pulled'
  grep -Fq "BOT_IMAGE=$old_image JAPANESE_WORKER_IMAGE=$old_worker_image MEDIA_WORKER_IMAGE=$old_media_worker_image compose up -d --no-deps --force-recreate bot" \
    "$case_root/compose.log" ||
    fail 'pulled previous japanese-worker image did not start the previous bot'
  grep -Fq "compose up -d --no-deps --force-recreate japanese-worker" "$case_root/compose.log" ||
    fail 'pulled previous japanese-worker image was not started'
  [[ -f $case_root/state/old_japanese_worker_image_present ]] ||
    fail 'missing previous worker image marker was not created by pull'
  grep -Fq 'Rolled back the bot' "$case_root/stderr" ||
    fail 'rollback after worker image pull was not reported'
}

run_missing_old_media_worker_image_pull_case() {
  local case_root
  case_root=$(setup_case pull-missing-media-worker)
  rm -f "$case_root/state/old_media_worker_image_present"
  if run_deploy "$case_root" new_media_worker_exited "$old_image" 2>"$case_root/stderr"; then
    fail 'failed deployment with missing previous media-worker image was reported as successful'
  fi
  grep -Fq "pull $old_media_worker_image" "$case_root/docker.log" ||
    fail 'missing previous media-worker image was not pulled'
  grep -Fq "compose up -d --no-deps --force-recreate media-worker" "$case_root/compose.log" ||
    fail 'pulled previous media-worker image was not started'
  [[ -f $case_root/state/old_media_worker_image_present ]] ||
    fail 'missing previous media-worker image marker was not created by pull'
  grep -Fq 'Rolled back the bot' "$case_root/stderr" ||
    fail 'rollback after media-worker image pull was not reported'
}

run_pull_failure_case() {
  local case_root
  case_root=$(setup_case pull-failure)
  rm -f "$case_root/state/old_bot_image_present"
  if MOCK_PULL_FAIL=1 \
    run_deploy "$case_root" new_exited "$old_image" 2>"$case_root/stderr"; then
    fail 'failed pull during rollback was reported as successful'
  fi
  grep -Fq "pull $old_image" "$case_root/docker.log" || fail 'previous image pull was not attempted'
  [[ $(grep -c 'compose up' "$case_root/compose.log") -eq 1 ]] ||
    fail 'rollback started a container after the previous bot image could not be pulled'
  grep -Fq 'Failed to pull the previous bot image' "$case_root/stderr" ||
    fail 'pull failure was not reported'
  grep -Fq 'To restore the previous release manually' "$case_root/stderr" ||
    fail 'pull failure did not print manual steps'
}

run_old_single_bot_rollback_failure_case() {
  local case_root
  case_root=$(setup_case old-single-bot-rollback-failure)
  if MOCK_OLD_COMPOSE_WORKERS=none \
    run_deploy "$case_root" rollback_compose_up_fail "$old_image" 2>"$case_root/stderr"; then
    fail 'failed rollback to old single-bot release was reported as successful'
  fi
  grep -Fq 'To restore the previous release manually' "$case_root/stderr" ||
    fail 'old single-bot rollback failure did not print manual steps'
  grep -Fq "printf 'BOT_IMAGE=%s\\n' '$old_image' > /opt/L4_DiscordBot/.deploy-bot-image.env" "$case_root/stderr" ||
    fail 'old single-bot manual steps did not write only BOT_IMAGE to .deploy-bot-image.env'
  if grep -Fq 'JAPANESE_WORKER_IMAGE' "$case_root/stderr"; then
    fail 'old single-bot manual steps mentioned JAPANESE_WORKER_IMAGE'
  fi
  if grep -Fq 'MEDIA_WORKER_IMAGE' "$case_root/stderr"; then
    fail 'old single-bot manual steps mentioned MEDIA_WORKER_IMAGE'
  fi
  if grep -Fq "pull $old_worker_image" "$case_root/stderr"; then
    fail 'old single-bot manual steps pulled a japanese-worker image that does not exist'
  fi
  if grep -Fq 'up -d --no-deps --force-recreate japanese-worker' "$case_root/stderr"; then
    fail 'old single-bot manual steps tried to start japanese-worker'
  fi
  grep -Fq 'com.docker.compose.service=japanese-worker' "$case_root/stderr" ||
    fail 'old single-bot manual steps did not show how to find leftover japanese-worker containers'
  grep -Fq 'com.docker.compose.service=media-worker' "$case_root/stderr" ||
    fail 'old single-bot manual steps did not show how to find leftover media-worker containers'
  grep -Fq 'com.docker.compose.service=media-worker | xargs -r sudo /usr/bin/docker stop' "$case_root/stderr" ||
    fail 'old single-bot manual steps did not stop leftover media-worker containers'
  grep -Fq 'com.docker.compose.service=media-worker | xargs -r sudo /usr/bin/docker rm -f' "$case_root/stderr" ||
    fail 'old single-bot manual steps did not remove leftover media-worker containers'
  grep -Fq 'up -d --no-deps --force-recreate bot' "$case_root/stderr" ||
    fail 'old single-bot manual steps did not start only the bot'
}

run_two_service_rollback_failure_case() {
  local case_root
  case_root=$(setup_case two-service-rollback-failure)
  if MOCK_OLD_COMPOSE_WORKERS=japanese \
    run_deploy "$case_root" rollback_compose_up_fail "$old_image" 2>"$case_root/stderr"; then
    fail 'failed two-service rollback was reported as successful'
  fi
  grep -Fq 'To restore the previous release manually' "$case_root/stderr" ||
    fail 'two-service rollback failure did not print manual steps'
  grep -Fq 'com.docker.compose.service=media-worker | xargs -r sudo /usr/bin/docker stop' "$case_root/stderr" ||
    fail 'two-service rollback manual steps did not stop leftover media-worker containers'
  grep -Fq 'com.docker.compose.service=media-worker | xargs -r sudo /usr/bin/docker rm -f' "$case_root/stderr" ||
    fail 'two-service rollback manual steps did not remove leftover media-worker containers'
  if grep -Fq "up -d --no-deps --force-recreate media-worker" "$case_root/stderr"; then
    fail 'two-service rollback manual steps tried to start media-worker'
  fi
}

run_worker_pull_failure_case() {
  local case_root
  case_root=$(setup_case pull-failure-worker)
  rm -f "$case_root/state/old_japanese_worker_image_present"
  # Bot イメージは取得でき、japanese-worker イメージだけ取得できない状況にする。
  if MOCK_PULL_FAIL_IMAGE="$old_worker_image" \
    run_deploy "$case_root" new_worker_exited "$old_image" 2>"$case_root/stderr"; then
    fail 'failed worker image pull during rollback was reported as successful'
  fi
  [[ $(cat "$case_root/state/bot_image" 2>/dev/null || true) == "$old_image" ]] ||
    fail 'bot was not restored when the previous worker image pull failed'
  grep -Fq "compose up -d --no-deps --force-recreate bot" "$case_root/compose.log" ||
    fail 'rollback did not start the previous bot before handling the worker'
  if grep -Eq 'compose up -d --no-deps --force-recreate japanese-worker$' "$case_root/compose.log"; then
    fail 'rollback started japanese-worker after its image pull failed'
  fi
  grep -Fq 'Failed to pull the previous japanese-worker image' "$case_root/stderr" ||
    fail 'worker image pull failure was not reported'
  grep -Fq 'To restore the previous release manually' "$case_root/stderr" ||
    fail 'worker image pull failure did not print manual steps'
  grep -Fq "$old_worker_image" "$case_root/stderr" ||
    fail 'worker image pull failure manual steps omitted the previous japanese-worker image'
  grep -Fq "$old_media_worker_image" "$case_root/stderr" ||
    fail 'worker image pull failure manual steps omitted the previous media-worker image'
}

run_compose_config_failure_case() {
  local case_root
  case_root=$(setup_case compose-config-failure)
  if MOCK_COMPOSE_CONFIG_FAIL=1 \
    run_deploy "$case_root" new_exited "$old_image" 2>"$case_root/stderr"; then
    fail 'compose config failure during rollback was reported as successful'
  fi
  grep -Fq "checkout --force --detach $old_commit" "$case_root/git.log" ||
    fail 'compose config failure did not roll back the compose configuration'
  [[ $(cat "$case_root/state/bot_image" 2>/dev/null || true) == "$old_image" ]] ||
    fail 'bot was not restored when compose config failed during rollback'
  grep -Fq "compose up -d --no-deps --force-recreate bot" "$case_root/compose.log" ||
    fail 'compose config failure did not restore the bot'
  if grep -Eq 'compose up -d --no-deps --force-recreate (japanese-worker|media-worker)$' "$case_root/compose.log"; then
    fail 'compose config failure started a worker without knowing whether the previous release has it'
  fi
  grep -Fq 'Failed to read services from the previous compose configuration' "$case_root/stderr" ||
    fail 'compose config failure was not reported'
  grep -Fq 'To restore the previous release manually' "$case_root/stderr" ||
    fail 'compose config failure did not print manual steps'
}

run_unknown_manual_instructions_case() {
  local case_root
  local bot_up_line
  local japanese_line
  local media_line
  local config_line
  case_root=$(setup_case unknown-manual)
  if MOCK_COMPOSE_CONFIG_FAIL=1 \
    run_deploy "$case_root" new_exited "$old_image" 2>"$case_root/stderr"; then
    fail 'failed deployment with unknown worker composition was reported as successful'
  fi
  grep -Fq 'To restore the previous release manually' "$case_root/stderr" ||
    fail 'unknown worker composition did not print manual steps'
  config_line=$(grep -n -F 'config --services' "$case_root/stderr" | head -n 1 | cut -d: -f1)
  bot_up_line=$(grep -n -F 'up -d --no-deps --force-recreate bot' "$case_root/stderr" | head -n 1 | cut -d: -f1)
  japanese_line=$(grep -n -F 'grep -Fxq japanese-worker' "$case_root/stderr" | head -n 1 | cut -d: -f1)
  media_line=$(grep -n -F 'grep -Fxq media-worker' "$case_root/stderr" | head -n 1 | cut -d: -f1)
  [[ -n $bot_up_line && -n $japanese_line && -n $media_line && -n $config_line ]] ||
    fail 'unknown worker manual steps did not include bot startup and conditional worker checks'
  [[ $bot_up_line -lt $japanese_line && $bot_up_line -lt $media_line ]] ||
    fail 'unknown worker manual steps did not start the bot before checking workers'
  grep -Fq "sudo /usr/bin/docker pull '$old_worker_image'" "$case_root/stderr" ||
    fail 'unknown worker manual steps omitted how to pull the japanese-worker image'
  grep -Fq "sudo /usr/bin/docker pull '$old_media_worker_image'" "$case_root/stderr" ||
    fail 'unknown worker manual steps omitted how to pull the media-worker image'
  grep -Fq 'BOT_IMAGE=%s\nJAPANESE_WORKER_IMAGE=%s\nMEDIA_WORKER_IMAGE=%s\n' "$case_root/stderr" ||
    fail 'unknown worker manual steps did not write all image variables'
  grep -Fq 'com.docker.compose.service=japanese-worker | xargs -r sudo /usr/bin/docker stop' "$case_root/stderr" ||
    fail 'unknown worker manual steps did not stop leftover japanese-worker containers'
  grep -Fq 'com.docker.compose.service=japanese-worker | xargs -r sudo /usr/bin/docker rm -f' "$case_root/stderr" ||
    fail 'unknown worker manual steps did not remove leftover japanese-worker containers'
  grep -Fq 'com.docker.compose.service=media-worker | xargs -r sudo /usr/bin/docker stop' "$case_root/stderr" ||
    fail 'unknown worker manual steps did not stop leftover media-worker containers'
  grep -Fq 'com.docker.compose.service=media-worker | xargs -r sudo /usr/bin/docker rm -f' "$case_root/stderr" ||
    fail 'unknown worker manual steps did not remove leftover media-worker containers'
}

run_success_case
run_initial_migration_capture_case
run_capture_multiple_containers_case
run_compose_ps_failure_case
run_rollback_case
run_worker_health_failure_case
run_media_worker_health_failure_case
run_two_service_rollback_case
run_old_single_bot_rollback_case
run_mismatched_state_rollback_case
run_compose_up_failure_case
run_unknown_image_case
run_unknown_commit_case
run_rollback_failure_case
run_missing_old_image_pull_case
run_missing_old_worker_image_pull_case
run_missing_old_media_worker_image_pull_case
run_pull_failure_case
run_old_single_bot_rollback_failure_case
run_two_service_rollback_failure_case
run_worker_pull_failure_case
run_compose_config_failure_case
run_unknown_manual_instructions_case
printf 'deploy bot release tests passed\n'
