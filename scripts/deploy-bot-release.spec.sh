#!/usr/bin/env bash
set -euo pipefail

repo_root=$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)
subject_health="$repo_root/scripts/deploy-bot-health.sh"
subject="$repo_root/scripts/deploy-bot-release.sh"
test_root=$(mktemp -d)
trap 'rm -rf -- "$test_root"' EXIT

new_image=ghcr.io/ciellllllllll/l4discord_bot:2222222222222222222222222222222222222222
old_image=ghcr.io/ciellllllllll/l4discord_bot:1111111111111111111111111111111111111111
old_commit=1111111111111111111111111111111111111111
test_backup_path=/opt/L4_DiscordBot/.deploy-db-backups/pre-deploy-test.dump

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

if [[ ${1:-} == compose ]]; then
  shift
  printf 'BOT_IMAGE=%s compose %s\n' "${BOT_IMAGE:-}" "$*" >>"${MOCK_COMPOSE_LOG:?}"
  case "$*" in
    'up -d --no-deps --force-recreate bot')
      if [[ ${BOT_IMAGE:-} == "$MOCK_NEW_IMAGE" ]]; then
        if [[ ${MOCK_MODE:-} == compose_up_fail ]]; then
          exit 1
        fi
        printf 'new-bot\n' >"$state_dir/current_container"
        printf '%s\n' "$BOT_IMAGE" >"$state_dir/current_image"
      else
        if [[ ${MOCK_MODE:-} == rollback_compose_up_fail ]]; then
          exit 1
        fi
        printf 'old-bot\n' >"$state_dir/current_container"
        printf '%s\n' "$BOT_IMAGE" >"$state_dir/current_image"
      fi
      exit 0
      ;;
    'ps -q bot')
      if [[ -f $state_dir/current_container ]]; then
        cat "$state_dir/current_container"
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

if [[ ${1:-} == inspect ]]; then
  [[ ${2:-} == -f ]] || exit 64
  format=${3:-}
  container=${4:-}
  if [[ ! -f $state_dir/current_container ]] || [[ $(cat "$state_dir/current_container") != "$container" ]]; then
    exit 1
  fi
  image=$(cat "$state_dir/current_image")
  is_new=false
  if [[ $image == "$MOCK_NEW_IMAGE" ]]; then
    is_new=true
  fi
  case "$format" in
    '{{.State.Status}}')
      if [[ $is_new == true ]]; then
        if [[ ${MOCK_MODE:-} == new_exited ]] || [[ ${MOCK_MODE:-} == rollback_compose_up_fail ]]; then
          printf 'exited\n'
        else
          printf 'running\n'
        fi
      else
        if [[ ${MOCK_MODE:-} == rollback_exited ]]; then
          printf 'exited\n'
        else
          printf 'running\n'
        fi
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
        if [[ ${MOCK_MODE:-} == new_exited || ${MOCK_MODE:-} == rollback_compose_up_fail ]]; then
          printf 'unhealthy\n'
        else
          printf 'healthy\n'
        fi
      elif [[ ${MOCK_MODE:-} == old_with_healthcheck ]]; then
        printf 'healthy\n'
      else
        exit 1
      fi
      ;;
    '{{if .State.Health}}{{.State.Health.Status}}{{else}}none{{end}}')
      if [[ $is_new == true ]] || [[ ${MOCK_MODE:-} == old_with_healthcheck ]]; then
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
  printf 'bot log line\n'
  exit 0
fi

if [[ ${1:-} == image ]] && [[ ${2:-} == inspect ]]; then
  if [[ ${3:-} == "$MOCK_OLD_IMAGE" ]] && [[ ! -f $state_dir/old_image_present ]]; then
    exit 1
  fi
  exit 0
fi

if [[ ${1:-} == pull ]]; then
  if [[ ${MOCK_PULL_FAIL:-0} == 1 ]]; then
    exit 1
  fi
  if [[ ${2:-} == "$MOCK_OLD_IMAGE" ]]; then
    touch "$state_dir/old_image_present"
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
  touch "$case_root/state/old_image_present"
  printf 'BOT_IMAGE=%s\n' "$new_image" >"$case_root/image.env"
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
  export MOCK_OLD_IMAGE="$old_image"
  export MOCK_MODE="$mode"
  export MOCK_GIT_CAT_FILE_FAIL="${MOCK_GIT_CAT_FILE_FAIL:-0}"
  export MOCK_PULL_FAIL="${MOCK_PULL_FAIL:-0}"
  image_env="$case_root/image.env"
  docker_cli() {
    docker "$@"
  }
  compose() {
    local env_image=
    if [[ -f $image_env ]]; then
      env_image=$(sed -n 's/^BOT_IMAGE=//p' "$image_env" | tail -n 1)
    fi
    BOT_IMAGE="$env_image" docker compose "$@"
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
    deploy_bot_release "$new_image" "$previous_image" "$test_backup_path" \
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

run_success_case() {
  local case_root
  case_root=$(setup_case success)
  if ! run_deploy "$case_root" healthy "$old_image" 2>"$case_root/stderr"; then
    fail 'successful deployment was reported as failed'
  fi
  [[ ! -s $case_root/git.log ]] || fail 'successful deployment ran rollback git commands'
  [[ $(grep -c 'compose up' "$case_root/compose.log") -eq 1 ]] ||
    fail 'successful deployment did not start the new bot exactly once'
  grep -Fq "BOT_IMAGE=$new_image compose up -d --no-deps --force-recreate bot" "$case_root/compose.log" ||
    fail 'successful deployment did not start the new image'
  [[ $(cat "$case_root/image.env") == "BOT_IMAGE=$new_image" ]] ||
    fail 'successful deployment changed .deploy-bot-image.env'
  [[ $(cat "$case_root/sleep.log") == 35 ]] || fail 'unexpected wait during successful deployment'
}

run_compose_ps_failure_case() {
  local case_root
  case_root=$(setup_case compose-ps-failure)
  if ! run_deploy "$case_root" compose_ps_fail "$old_image" 2>"$case_root/stderr"; then
    fail 'healthy deployment was reported as failed when compose ps failed'
  fi
  [[ ! -s $case_root/git.log ]] || fail 'compose ps failure rolled back a healthy deployment'
  [[ $(grep -c 'compose up' "$case_root/compose.log") -eq 1 ]] ||
    fail 'compose ps failure started another bot container'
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
  [[ $(cat "$case_root/image.env") == "BOT_IMAGE=$old_image" ]] ||
    fail 'rollback did not restore .deploy-bot-image.env'
  [[ $(grep -c 'compose up' "$case_root/compose.log") -eq 2 ]] ||
    fail 'rollback did not start the previous bot after the new one'
  grep -Fq "BOT_IMAGE=$old_image compose up -d --no-deps --force-recreate bot" "$case_root/compose.log" ||
    fail 'rollback did not start the previous image'
  if grep -Fq "pull $old_image" "$case_root/docker.log"; then
    fail 'rollback pulled an image that was already present'
  fi
  [[ $(cat "$case_root/sleep.log") == 35 ]] ||
    fail 'rollback did not wait before confirming the previous bot stayed running'
  grep -Fq "$test_backup_path" "$case_root/stderr" ||
    fail 'failed deployment did not report the database backup location'
  grep -Fq 'Rolled back the bot' "$case_root/stderr" ||
    fail 'successful rollback was not reported'
}

run_mismatched_state_rollback_case() {
  local case_root
  local previous_image
  case_root=$(setup_case mismatched-state)
  # 前回の配備が途中で止まり、HEAD と .deploy-bot-image.env は新しい版を指している。
  # 動いているコンテナは前の版のまま。
  printf 'old-bot\n' >"$case_root/state/current_container"
  printf '%s\n' "$old_image" >"$case_root/state/current_image"
  printf 'BOT_IMAGE=%s\n' "$new_image" >"$case_root/image.env"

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
  [[ $(cat "$case_root/image.env") == "BOT_IMAGE=$old_image" ]] ||
    fail 'mismatched state did not write the running container image to .deploy-bot-image.env'
  grep -Fq "BOT_IMAGE=$old_image compose up -d --no-deps --force-recreate bot" "$case_root/compose.log" ||
    fail 'mismatched state did not start the running container image'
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
  grep -Fq "BOT_IMAGE=$old_image compose up -d --no-deps --force-recreate bot" "$case_root/compose.log" ||
    fail 'compose up failure did not start the previous image'
  [[ $(cat "$case_root/image.env") == "BOT_IMAGE=$old_image" ]] ||
    fail 'compose up failure did not restore .deploy-bot-image.env'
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
    fail 'unknown rollback target started another bot container'
  [[ $(cat "$case_root/image.env") == "BOT_IMAGE=$new_image" ]] ||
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
    fail 'missing previous commit started another bot container'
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
  grep -Fq "$old_image" "$case_root/stderr" || fail 'manual steps omitted the previous image'
  grep -Fq "$old_commit" "$case_root/stderr" || fail 'manual steps omitted the previous commit'
  grep -Fq "$test_backup_path" "$case_root/stderr" ||
    fail 'rollback failure did not report the database backup location'
}

run_missing_old_image_pull_case() {
  local case_root
  case_root=$(setup_case pull-missing)
  rm -f "$case_root/state/old_image_present"
  if run_deploy "$case_root" new_exited "$old_image" 2>"$case_root/stderr"; then
    fail 'failed deployment with missing previous image was reported as successful'
  fi
  grep -Fq "pull $old_image" "$case_root/docker.log" ||
    fail 'missing previous image was not pulled'
  grep -Fq "BOT_IMAGE=$old_image compose up -d --no-deps --force-recreate bot" "$case_root/compose.log" ||
    fail 'pulled previous image was not started'
  [[ -f $case_root/state/old_image_present ]] ||
    fail 'missing previous image marker was not created by pull'
  grep -Fq 'Rolled back the bot' "$case_root/stderr" ||
    fail 'rollback after pull was not reported'
}

run_pull_failure_case() {
  local case_root
  case_root=$(setup_case pull-failure)
  rm -f "$case_root/state/old_image_present"
  if MOCK_PULL_FAIL=1 \
    run_deploy "$case_root" new_exited "$old_image" 2>"$case_root/stderr"; then
    fail 'failed pull during rollback was reported as successful'
  fi
  grep -Fq "pull $old_image" "$case_root/docker.log" || fail 'previous image pull was not attempted'
  [[ $(grep -c 'compose up' "$case_root/compose.log") -eq 1 ]] ||
    fail 'rollback started a container after the previous image could not be pulled'
  grep -Fq 'Failed to pull the previous bot image' "$case_root/stderr" ||
    fail 'pull failure was not reported'
  grep -Fq 'To restore the previous release manually' "$case_root/stderr" ||
    fail 'pull failure did not print manual steps'
}

run_success_case
run_compose_ps_failure_case
run_rollback_case
run_mismatched_state_rollback_case
run_compose_up_failure_case
run_unknown_image_case
run_unknown_commit_case
run_rollback_failure_case
run_missing_old_image_pull_case
run_pull_failure_case
printf 'deploy bot release tests passed\n'
