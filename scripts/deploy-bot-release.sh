#!/usr/bin/env bash
# 新しい Bot イメージを起動して健康状態を判定し、失敗したら配備前の版へ戻す。
# 使用前に docker_cli, compose, run_git 関数、image_env 変数、deploy-bot-health.sh を読み込んでおく。

bot_image_pattern='^ghcr\.io/ciellllllllll/l4discord_bot:[0-9a-f]{40}$'

# 手動で前の版へ戻すときの手順をログに出す。
print_manual_rollback_instructions() {
  local previous_image=$1
  local previous_commit=$2
  local backup_path=$3
  local image_value=${previous_image:-<previous-image>}
  local commit_value=${previous_commit:-<previous-commit>}
  local backup_value=${backup_path:-/opt/L4_DiscordBot/.deploy-db-backups}

  {
    echo 'To restore the previous release manually on the VPS:'
    echo '  cd /opt/L4_DiscordBot'
    echo "  git -c safe.directory=/opt/L4_DiscordBot checkout --force --detach $commit_value"
    echo "  printf 'BOT_IMAGE=%s\\n' '$image_value' > /opt/L4_DiscordBot/.deploy-bot-image.env"
    echo '  chmod 0644 /opt/L4_DiscordBot/.deploy-bot-image.env'
    echo "  sudo /usr/bin/docker pull '$image_value'"
    echo '  sudo /usr/bin/docker compose -p l4discord --env-file /etc/l4discord/l4discord-compose.env --env-file /opt/L4_DiscordBot/.deploy-bot-image.env up -d --no-deps --force-recreate bot'
    echo '  sudo /usr/bin/docker compose -p l4discord --env-file /etc/l4discord/l4discord-compose.env --env-file /opt/L4_DiscordBot/.deploy-bot-image.env ps'
    echo '  sudo /usr/bin/docker logs --tail 200 <bot-container>'
    echo "The database was not rolled back. Pre-deploy database backup: $backup_value"
  } >&2
}

# 配備前に動いていたイメージと docker-compose.yml へ戻して起動する。
# 戻す先が不明なときは何も変更せず、手順を出して失敗を返す。
# 成功なら 0、失敗なら 1 を返す。
rollback_bot_deployment() {
  local previous_image=$1
  local previous_commit=$2
  local previous_image_env_existed=$3
  local previous_image_env_content=$4
  local backup_path=$5
  local restored_container
  local restored_logs

  if ! printf '%s\n' "$previous_image" | grep -Eq "$bot_image_pattern"; then
    echo "Cannot roll back because the previous bot image is unknown or invalid: '${previous_image}'." >&2
    print_manual_rollback_instructions "$previous_image" "$previous_commit" "$backup_path"
    return 1
  fi
  if ! printf '%s\n' "$previous_commit" | grep -Eq '^[0-9a-f]{40}$'; then
    echo "Cannot roll back because the previous release commit is unknown or invalid: '${previous_commit}'." >&2
    print_manual_rollback_instructions "$previous_image" "$previous_commit" "$backup_path"
    return 1
  fi
  if ! run_git cat-file -e "${previous_commit}^{commit}" 2>/dev/null; then
    echo "Cannot roll back because the previous release commit $previous_commit is not in the repository." >&2
    print_manual_rollback_instructions "$previous_image" "$previous_commit" "$backup_path"
    return 1
  fi

  echo "Rolling back the bot to image $previous_image (commit $previous_commit)." >&2

  if ! run_git checkout --force --detach "$previous_commit"; then
    echo "Failed to check out the previous release commit $previous_commit." >&2
    print_manual_rollback_instructions "$previous_image" "$previous_commit" "$backup_path"
    return 1
  fi

  # compose は sudo 経由で環境変数が消えるため、.deploy-bot-image.env から BOT_IMAGE を読む。
  # 前のファイルが無かった場合も、戻している間だけ前のイメージを書いておく。
  if [ "$previous_image_env_existed" = true ]; then
    if ! printf '%s\n' "$previous_image_env_content" > "$image_env"; then
      echo "Failed to restore $image_env." >&2
      print_manual_rollback_instructions "$previous_image" "$previous_commit" "$backup_path"
      return 1
    fi
  else
    if ! printf 'BOT_IMAGE=%s\n' "$previous_image" > "$image_env"; then
      echo "Failed to write $image_env for rollback." >&2
      print_manual_rollback_instructions "$previous_image" "$previous_commit" "$backup_path"
      return 1
    fi
  fi
  if ! chmod 0644 "$image_env"; then
    echo "Failed to set permissions on $image_env." >&2
    print_manual_rollback_instructions "$previous_image" "$previous_commit" "$backup_path"
    return 1
  fi

  # 前の版のイメージは immutable タグで GHCR に残っている想定。VPS から消えていれば pull する。
  if ! docker_cli image inspect "$previous_image" >/dev/null 2>&1; then
    echo "Previous bot image $previous_image is not present locally; pulling it from GHCR." >&2
    if ! docker_cli pull "$previous_image"; then
      echo "Failed to pull the previous bot image $previous_image." >&2
      print_manual_rollback_instructions "$previous_image" "$previous_commit" "$backup_path"
      return 1
    fi
  fi

  if ! compose up -d --no-deps --force-recreate bot; then
    echo 'Failed to start the previous bot container.' >&2
    print_manual_rollback_instructions "$previous_image" "$previous_commit" "$backup_path"
    return 1
  fi

  restored_container=$(compose ps -q bot || true)
  if [ -z "$restored_container" ]; then
    echo 'The previous bot container was not found after rollback.' >&2
    print_manual_rollback_instructions "$previous_image" "$previous_commit" "$backup_path"
    return 1
  fi
  if ! wait_for_restored_bot "$restored_container" "$previous_image"; then
    echo 'The previous bot container did not pass the running check after rollback.' >&2
    if ! compose ps; then
      echo 'Failed to show compose status after rollback.' >&2
    fi
    restored_logs=$(docker_cli logs "$restored_container" 2>&1 || true)
    printf '%s\n' "$restored_logs" | tail -n 200
    print_manual_rollback_instructions "$previous_image" "$previous_commit" "$backup_path"
    return 1
  fi

  if ! compose ps; then
    echo 'Failed to show compose status after rollback.' >&2
  fi
  restored_logs=$(docker_cli logs "$restored_container" 2>&1 || true)
  printf '%s\n' "$restored_logs" | tail -n 200
  echo "Rolled back the bot to image $previous_image (commit $previous_commit)." >&2
  return 0
}

# 新しい Bot を起動して判定する。失敗したら前の版へ戻し、成否に関係なく失敗を返す。
# 引数: 新しいイメージ, 前のイメージ, 前のコミット, 前の .deploy-bot-image.env の有無,
#       前の .deploy-bot-image.env の内容, 配備前 DB バックアップの場所
# 成功なら 0、失敗（戻せた場合も含む）なら 1 を返す。
deploy_bot_release() {
  local new_image=$1
  local previous_image=$2
  local previous_commit=$3
  local previous_image_env_existed=$4
  local previous_image_env_content=$5
  local backup_path=$6
  local bot_container=
  local bot_logs=
  local bot_deployment_ok=false

  if ! compose up -d --no-deps --force-recreate bot; then
    echo 'compose up failed for the new bot image.' >&2
  else
    bot_container=$(compose ps -q bot || true)
    if [ -n "$bot_container" ]; then
      if wait_for_bot_healthy "$bot_container" "$new_image"; then
        bot_deployment_ok=true
      fi
    else
      echo 'Bot container was not found after compose up.' >&2
    fi
  fi

  if ! compose ps; then
    bot_deployment_ok=false
  fi
  if [ -n "$bot_container" ]; then
    bot_logs=$(docker_cli logs "$bot_container" 2>&1 || true)
    printf '%s\n' "$bot_logs" | tail -n 200
  fi

  if [ "$bot_deployment_ok" = true ]; then
    return 0
  fi

  echo 'Deployment of the new bot image failed.' >&2
  echo "The database was not rolled back. Pre-deploy database backup: ${backup_path:-/opt/L4_DiscordBot/.deploy-db-backups}" >&2
  if ! rollback_bot_deployment \
    "$previous_image" \
    "$previous_commit" \
    "$previous_image_env_existed" \
    "$previous_image_env_content" \
    "$backup_path"; then
    echo 'Rollback to the previous release failed; manual recovery is required.' >&2
  fi
  if [ "$previous_image_env_existed" != true ]; then
    if ! rm -f -- "$image_env"; then
      echo "Failed to remove $image_env to restore its previous state." >&2
    fi
  fi
  return 1
}
