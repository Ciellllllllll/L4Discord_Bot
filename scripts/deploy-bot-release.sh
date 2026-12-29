#!/usr/bin/env bash
# 新しい Bot イメージと japanese-worker イメージを起動して健康状態を判定し、失敗したら配備前の版へ戻す。
# 使用前に docker_cli, compose, run_git 関数、image_env 変数、deploy-bot-health.sh を読み込んでおく。

bot_image_repository='ghcr.io/ciellllllllll/l4discord_bot'
japanese_worker_image_repository='ghcr.io/ciellllllllll/l4discord_bot-japanese-worker'
bot_image_pattern='^ghcr\.io/ciellllllllll/l4discord_bot:[0-9a-f]{40}$'
japanese_worker_image_pattern='^ghcr\.io/ciellllllllll/l4discord_bot-japanese-worker:[0-9a-f]{40}$'

# .deploy-bot-image.env に、指定したコミットの Bot と japanese-worker のイメージを書く。
# compose はこのファイルから BOT_IMAGE と JAPANESE_WORKER_IMAGE を読む。
# 使用前に image_env 変数を定義しておく。成功なら 0、失敗なら 1 を返す。
write_release_image_env() {
  local commit=$1

  if ! printf 'BOT_IMAGE=%s\nJAPANESE_WORKER_IMAGE=%s\n' \
    "$bot_image_repository:$commit" \
    "$japanese_worker_image_repository:$commit" > "$image_env"; then
    echo "Failed to write $image_env." >&2
    return 1
  fi
  if ! chmod 0644 "$image_env"; then
    echo "Failed to set permissions on $image_env." >&2
    return 1
  fi
}

# 配備前に動いている Bot コンテナのイメージを返す。
# イメージのタグはコミットの SHA なので、戻す先のコミットもこの値から決まる。
# 使用前に docker_cli, compose 関数を定義しておく。分からないときは 1 を返す。
capture_previous_bot_image() {
  local bot_container
  local image

  bot_container=$(compose ps -q bot || true)
  if [ -z "$bot_container" ]; then
    echo 'Could not find a running bot container before deployment; rollback will not be possible.' >&2
    return 1
  fi
  if ! image=$(docker_cli inspect -f '{{.Config.Image}}' "$bot_container" 2>/dev/null); then
    echo "Could not inspect the running bot container $bot_container; rollback will not be possible." >&2
    return 1
  fi
  if ! printf '%s\n' "$image" | grep -Eq "$bot_image_pattern"; then
    echo "Unexpected running bot image '$image'; rollback will not be possible." >&2
    return 1
  fi
  printf '%s\n' "$image"
}

print_container_logs() {
  local container=$1
  local logs

  logs=$(docker_cli logs "$container" 2>&1 || true)
  printf '%s\n' "$logs" | tail -n 200
}

# 手動で前の版へ戻すときの手順をログに出す。
# has_japanese_worker は前の版に japanese-worker があるかを表す（true / false / unknown）。
# false のときは japanese-worker を持たない旧単一 Bot 版への戻し方にし、ワーカーの残骸を片付ける。
print_manual_rollback_instructions() {
  local previous_image=$1
  local previous_commit=$2
  local backup_path=$3
  local has_japanese_worker=${4:-unknown}
  local image_value=${previous_image:-<previous-bot-image>}
  local worker_image_value
  local commit_value=${previous_commit:-<previous-commit>}
  local backup_value=${backup_path:-/opt/L4_DiscordBot/.deploy-db-backups}

  if [ -n "$previous_commit" ]; then
    worker_image_value="$japanese_worker_image_repository:$previous_commit"
  else
    worker_image_value='<previous-japanese-worker-image>'
  fi
  if [ "$has_japanese_worker" = false ]; then
    {
      echo 'To restore the previous release manually on the VPS:'
      echo '  cd /opt/L4_DiscordBot'
      echo "  git -c safe.directory=/opt/L4_DiscordBot checkout --force --detach $commit_value"
      echo "  sudo /usr/bin/docker ps -aq --filter label=com.docker.compose.project=l4discord --filter label=com.docker.compose.service=japanese-worker | xargs -r sudo /usr/bin/docker stop"
      echo "  sudo /usr/bin/docker ps -aq --filter label=com.docker.compose.project=l4discord --filter label=com.docker.compose.service=japanese-worker | xargs -r sudo /usr/bin/docker rm -f"
      echo "  printf 'BOT_IMAGE=%s\\n' '$image_value' > /opt/L4_DiscordBot/.deploy-bot-image.env"
      echo '  chmod 0644 /opt/L4_DiscordBot/.deploy-bot-image.env'
      echo "  sudo /usr/bin/docker pull '$image_value'"
      echo '  sudo /usr/bin/docker compose -p l4discord --env-file /etc/l4discord/l4discord-compose.env --env-file /opt/L4_DiscordBot/.deploy-bot-image.env up -d --no-deps --force-recreate bot'
      echo '  sudo /usr/bin/docker compose -p l4discord --env-file /etc/l4discord/l4discord-compose.env --env-file /opt/L4_DiscordBot/.deploy-bot-image.env ps'
      echo '  sudo /usr/bin/docker logs --tail 200 <bot-container>'
      echo "The database was not rolled back. Pre-deploy database backup: $backup_value"
    } >&2
    return
  fi
  {
    echo 'To restore the previous release manually on the VPS:'
    echo '  cd /opt/L4_DiscordBot'
    echo "  git -c safe.directory=/opt/L4_DiscordBot checkout --force --detach $commit_value"
    echo "  printf 'BOT_IMAGE=%s\\nJAPANESE_WORKER_IMAGE=%s\\n' '$image_value' '$worker_image_value' > /opt/L4_DiscordBot/.deploy-bot-image.env"
    echo '  chmod 0644 /opt/L4_DiscordBot/.deploy-bot-image.env'
    echo "  sudo /usr/bin/docker pull '$image_value'"
    echo "  sudo /usr/bin/docker pull '$worker_image_value'"
    echo '  sudo /usr/bin/docker compose -p l4discord --env-file /etc/l4discord/l4discord-compose.env --env-file /opt/L4_DiscordBot/.deploy-bot-image.env up -d --no-deps --force-recreate japanese-worker bot'
    echo '  sudo /usr/bin/docker compose -p l4discord --env-file /etc/l4discord/l4discord-compose.env --env-file /opt/L4_DiscordBot/.deploy-bot-image.env ps'
    echo '  sudo /usr/bin/docker logs --tail 200 <bot-container>'
    echo '  sudo /usr/bin/docker logs --tail 200 <japanese-worker-container>'
    echo "The database was not rolled back. Pre-deploy database backup: $backup_value"
  } >&2
}

# ローカルに無いイメージだけ GHCR から pull する。成功なら 0、失敗なら 1 を返す。
pull_image_if_missing() {
  local image=$1
  local label=$2

  if ! docker_cli image inspect "$image" >/dev/null 2>&1; then
    echo "$label image $image is not present locally; pulling it from GHCR." >&2
    if ! docker_cli pull "$image"; then
      echo "Failed to pull the $label image $image." >&2
      return 1
    fi
  fi
}

# compose プロジェクトに属する指定サービスのコンテナを停止して削除する。
# 前の版の compose からサービス自体が消えている場合に、残ったコンテナを片付けるために使う。
stop_service_containers() {
  local service=$1
  local containers
  local container

  if ! containers=$(docker_cli ps -aq \
    --filter 'label=com.docker.compose.project=l4discord' \
    --filter "label=com.docker.compose.service=$service"); then
    echo "Failed to find existing $service containers." >&2
    return 1
  fi
  for container in $containers; do
    if ! docker_cli stop "$container"; then
      echo "Failed to stop existing $service container $container." >&2
      return 1
    fi
    if ! docker_cli rm -f "$container"; then
      echo "Failed to remove existing $service container $container." >&2
      return 1
    fi
  done
}

# 配備前に動いていたイメージと docker-compose.yml へ戻して起動する。
# 戻す先が不明なときは何も変更せず、手順を出して失敗を返す。
# 成功なら 0、失敗なら 1 を返す。
rollback_bot_deployment() {
  local previous_image=$1
  local backup_path=$2
  local previous_commit=
  local previous_worker_image=
  local previous_services=
  local has_japanese_worker=unknown
  local services_known=true
  local restored_worker_container=
  local restored_bot_container=

  if ! printf '%s\n' "$previous_image" | grep -Eq "$bot_image_pattern"; then
    echo "Cannot roll back because the previous bot image is unknown or invalid: '${previous_image}'." >&2
    print_manual_rollback_instructions "$previous_image" '' "$backup_path" unknown
    return 1
  fi
  previous_commit=${previous_image##*:}
  if ! run_git cat-file -e "${previous_commit}^{commit}" 2>/dev/null; then
    echo "Cannot roll back because the previous release commit $previous_commit is not in the repository." >&2
    print_manual_rollback_instructions "$previous_image" "$previous_commit" "$backup_path" unknown
    return 1
  fi

  echo "Rolling back the release to image $previous_image (commit $previous_commit)." >&2

  if ! run_git checkout --force --detach "$previous_commit"; then
    echo "Failed to check out the previous release commit $previous_commit." >&2
    print_manual_rollback_instructions "$previous_image" "$previous_commit" "$backup_path" unknown
    return 1
  fi

  # compose は .deploy-bot-image.env から BOT_IMAGE と JAPANESE_WORKER_IMAGE を読む。
  # 前のファイルの中身には頼らず、動いている Bot コンテナのイメージを常に書き戻す。
  if ! write_release_image_env "$previous_commit"; then
    print_manual_rollback_instructions "$previous_image" "$previous_commit" "$backup_path" unknown
    return 1
  fi

  if previous_services=$(compose config --services); then
    if printf '%s\n' "$previous_services" | grep -Fxq japanese-worker; then
      has_japanese_worker=true
    else
      has_japanese_worker=false
    fi
  else
    services_known=false
    has_japanese_worker=unknown
    echo 'Failed to read services from the previous compose configuration.' >&2
  fi

  # ワーカーの有無や復旧結果に関係なく Bot を先に戻す。
  # Bot の復旧をワーカーの失敗で止めないため、Bot の確認が終わってからワーカーを扱う。
  if ! pull_image_if_missing "$previous_image" 'previous bot'; then
    print_manual_rollback_instructions "$previous_image" "$previous_commit" "$backup_path" "$has_japanese_worker"
    return 1
  fi
  if ! compose up -d --no-deps --force-recreate bot; then
    echo 'Failed to start the previous bot container.' >&2
    print_manual_rollback_instructions "$previous_image" "$previous_commit" "$backup_path" "$has_japanese_worker"
    return 1
  fi

  restored_bot_container=$(compose ps -q bot || true)
  if [ -z "$restored_bot_container" ]; then
    echo 'The previous bot container was not found after rollback.' >&2
    print_manual_rollback_instructions "$previous_image" "$previous_commit" "$backup_path" "$has_japanese_worker"
    return 1
  fi
  if ! wait_for_restored_bot "$restored_bot_container" "$previous_image"; then
    echo 'The previous bot container did not pass the running check after rollback.' >&2
    if ! compose ps; then
      echo 'Failed to show compose status after rollback.' >&2
    fi
    print_container_logs "$restored_bot_container"
    print_manual_rollback_instructions "$previous_image" "$previous_commit" "$backup_path" "$has_japanese_worker"
    return 1
  fi

  if [ "$services_known" != true ]; then
    echo 'Could not determine whether the previous release includes japanese-worker; handle japanese-worker manually.' >&2
    print_manual_rollback_instructions "$previous_image" "$previous_commit" "$backup_path" unknown
    return 1
  fi

  if [ "$has_japanese_worker" = true ]; then
    previous_worker_image="$japanese_worker_image_repository:$previous_commit"
    if ! pull_image_if_missing "$previous_worker_image" 'previous japanese-worker'; then
      print_manual_rollback_instructions "$previous_image" "$previous_commit" "$backup_path" true
      return 1
    fi
    if ! compose up -d --no-deps --force-recreate japanese-worker; then
      echo 'Failed to start the previous japanese-worker container.' >&2
      print_manual_rollback_instructions "$previous_image" "$previous_commit" "$backup_path" true
      return 1
    fi

    restored_worker_container=$(compose ps -q japanese-worker || true)
    if [ -z "$restored_worker_container" ]; then
      echo 'The previous japanese-worker container was not found after rollback.' >&2
      print_manual_rollback_instructions "$previous_image" "$previous_commit" "$backup_path" true
      return 1
    fi
    if ! wait_for_restored_service japanese-worker "$restored_worker_container" "$previous_worker_image"; then
      echo 'The previous japanese-worker container did not pass the running check after rollback.' >&2
      print_container_logs "$restored_worker_container"
      print_manual_rollback_instructions "$previous_image" "$previous_commit" "$backup_path" true
      return 1
    fi
  else
    # 前の版が japanese-worker を持たない場合は、残っているワーカーを片付ける。
    if ! stop_service_containers japanese-worker; then
      echo 'Failed to stop and remove existing japanese-worker containers.' >&2
      print_manual_rollback_instructions "$previous_image" "$previous_commit" "$backup_path" false
      return 1
    fi
  fi

  if ! compose ps; then
    echo 'Failed to show compose status after rollback.' >&2
  fi
  if [ -n "$restored_bot_container" ]; then
    print_container_logs "$restored_bot_container"
  fi
  if [ -n "$restored_worker_container" ]; then
    print_container_logs "$restored_worker_container"
  fi
  echo "Rolled back the bot to image $previous_image (commit $previous_commit)." >&2
  return 0
}

# 新しい japanese-worker と Bot を起動して判定する。失敗したら両方とも前の版へ戻し、成否に関係なく失敗を返す。
# 引数: 新しい Bot イメージ, 新しい japanese-worker イメージ, 前の Bot イメージ, 配備前 DB バックアップの場所
# 成功なら 0、失敗（戻せた場合も含む）なら 1 を返す。
deploy_bot_release() {
  local new_bot_image=$1
  local new_worker_image=$2
  local previous_bot_image=$3
  local backup_path=$4
  local bot_container=
  local worker_container=
  local deployment_ok=false

  if ! printf '%s\n' "$new_worker_image" | grep -Eq "$japanese_worker_image_pattern"; then
    echo "Cannot deploy because the japanese-worker image is invalid: '${new_worker_image}'." >&2
    return 1
  fi

  if ! compose up -d --no-deps --force-recreate japanese-worker bot; then
    echo 'compose up failed for the new release images.' >&2
  else
    worker_container=$(compose ps -q japanese-worker || true)
    bot_container=$(compose ps -q bot || true)
    if [ -z "$worker_container" ]; then
      echo 'japanese-worker container was not found after compose up.' >&2
    elif [ -z "$bot_container" ]; then
      echo 'Bot container was not found after compose up.' >&2
    elif wait_for_service_healthy japanese-worker "$worker_container" "$new_worker_image"; then
      if wait_for_service_healthy Bot "$bot_container" "$new_bot_image"; then
        deployment_ok=true
      fi
    fi
  fi

  if ! compose ps; then
    echo 'Failed to show compose status after deployment.' >&2
  fi
  if [ -n "$worker_container" ]; then
    print_container_logs "$worker_container"
  fi
  if [ -n "$bot_container" ]; then
    print_container_logs "$bot_container"
  fi

  if [ "$deployment_ok" = true ]; then
    return 0
  fi

  echo 'Deployment of the new release failed.' >&2
  echo "The database was not rolled back. Pre-deploy database backup: ${backup_path:-/opt/L4_DiscordBot/.deploy-db-backups}" >&2
  if ! rollback_bot_deployment "$previous_bot_image" "$backup_path"; then
    echo 'Rollback to the previous release failed; manual recovery is required.' >&2
  fi
  return 1
}
