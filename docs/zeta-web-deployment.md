# Zeta Web 配備・運用ガイド

この文書は `apps/zeta-web` を既存Botとは別のsystemdサービスとして配備する手順です。例示ドメイン、ID、秘密情報はすべて置き換えてください。Zeta公式の素材やソースは使用しません。

## 1. Discord OAuthアプリとアクセスロール

1. [Discord Developer Portal](https://discord.com/developers/applications) で専用Applicationを作成します。
2. OAuth2のRedirectsへ、ローカル検証用の `http://localhost:8790/auth/discord/callback` を登録します。
3. 本番ドメインとTLSが準備できた後だけ、`https://<本番ドメイン>/auth/discord/callback` を追加します。HTTPの本番callbackは登録しません。
4. OAuth2 Client IDとClient Secretを取得し、Webサービス専用EnvironmentFileへ保存します。scopeはアプリが要求する `identify` だけです。
5. 対象ギルドに専用ロールを作成し、そのIDを `ZETA_ACCESS_ROLE_ID` に設定します。一般利用者にはこのロールを付与します。
6. `OWNER_ID` はロールなしでも利用できます。管理画面もOWNERだけが利用でき、既存の `ADMIN_ROLE_ID` は参照しません。
7. Bot tokenには対象ギルドのメンバーをDiscord REST APIで確認できる権限が必要です。OAuth user tokenでギルド一覧を取得しない構成です。

ローカルでは `ZETA_PUBLIC_URL=http://localhost:8790`、`ZETA_HOST=127.0.0.1` を使用します。認証情報がない環境ではcallback実行を省略し、Developer Portalのredirect設定と `/health`、`/ready` までを確認します。

`npm run zeta:dev`はserver processだけへリポジトリルートの`.env`を読み込ませます。Botと共通の`DISCORD_TOKEN`、`GUILD_ID`、`OWNER_ID`、`DATABASE_URL`、`DEEPSEEK_API_KEY`は既存値を利用できますが、`DISCORD_OAUTH_CLIENT_ID`、`DISCORD_OAUTH_CLIENT_SECRET`、`ZETA_ACCESS_ROLE_ID`、`ZETA_SESSION_SECRET`は追加設定が必要です。別のWeb専用開発envを使用する場合は、起動前に`DOTENV_CONFIG_PATH`へその絶対パスを設定してください。Vite processの環境からは、このdotenv pathとDiscord、Zeta、DeepSeek、PostgreSQLのserver専用設定を除外します。

### ローカルSniffyOtterデバッグ

`npm run zeta:dev` で起動した場合に限り、Ollama上の `sniffyotter-novel-nsfw:q4km` がモデル選択へ追加されます。事前にOllamaを起動し、次のコマンドでモデルタグが存在することを確認してください。Zeta WebはOllamaプロセスやモデルの起動・停止を管理しません。

```bash
ollama list
npm run zeta:dev
```

既定の接続先は `http://127.0.0.1:11434` です。必要な場合だけ `.env` で `ZETA_DEBUG_OLLAMA_BASE_URL` と `ZETA_DEBUG_OLLAMA_MODEL` を上書きできます。接続先はloopback URL以外を拒否します。Ollamaまたは指定モデルを検出できない場合、SniffyOtterは新規選択肢へ表示されず、保存済みルームでは利用不可として表示されます。

Ollama daemon側もloopbackだけでlistenさせます。`OLLAMA_HOST`を外部interfaceへ変更せず、Windowsでは `Get-NetTCPConnection -LocalPort 11434`、Linuxでは `ss -ltnp | grep 11434` などで `127.0.0.1` または `::1` だけにbindされていることを確認してください。Zeta WebはOllama向けHTTP redirectも拒否します。

SniffyOtterが担当するのは本文生成だけです。入力前・出力後の安全分類、要約、発話候補は常にDeepSeek Flashを使用するため、ローカルデバッグでも有効な `DEEPSEEK_API_KEY` が必要です。ローカル生成に失敗してもDeepSeek本文生成へフォールバックしません。`NODE_ENV=production` ではデバッグフラグが設定されていてもローカルモデル統合は無効になります。

## 2. インストールと設定

```bash
cd /opt/l4-discordbot
npm ci
npm --prefix apps/zeta-web ci
npm run zeta:build
```

`deploy/zeta-web/zeta-web.env.example` を `/etc/l4-discordbot/zeta-web.env` へコピーし、実値を入力します。

```bash
sudo useradd --system --user-group --home-dir /var/lib/l4-zeta --shell /usr/sbin/nologin l4-zeta
sudo install -d -o root -g l4-zeta -m 0750 /etc/l4-discordbot
sudo install -d -o l4-zeta -g l4-zeta -m 0700 /var/lib/l4-zeta/uploads
sudo install -o root -g l4-zeta -m 0640 deploy/zeta-web/zeta-web.env.example /etc/l4-discordbot/zeta-web.env
```

`ZETA_SESSION_SECRET` は32文字以上の暗号学的乱数にします。EnvironmentFile、Discord token、OAuth secret、DeepSeek key、DB接続情報をリポジトリ、ブラウザ、ログへ出さないでください。

## 3. migrationとサービス起動

配備前にDBバックアップを取得し、専用schemaへmigrationします。

```bash
sudo install -o root -g root -m 0644 deploy/zeta-web/l4-zeta-web.service.example /etc/systemd/system/l4-zeta-web.service
sudo systemctl daemon-reload
sudo systemctl enable --now l4-zeta-web
curl --fail http://127.0.0.1:8790/health
curl --fail http://127.0.0.1:8790/ready
```

EnvironmentFileをshellへ展開せず、systemd経由で `ExecStartPre` のmigrationを実行してください。手動migrationが必要な場合も一時unitへEnvironmentFileを渡します。

```bash
sudo systemd-run --wait --pipe --uid=l4-zeta \
  --property=EnvironmentFile=/etc/l4-discordbot/zeta-web.env \
  --working-directory=/opt/l4-discordbot \
  /usr/bin/npm run zeta:migrate
sudo systemctl restart l4-zeta-web
sudo systemctl status l4-zeta-web
```

## 4. NginxとTLS

`deploy/zeta-web/nginx.conf.example` の `chat.example.invalid` と証明書パスを置換します。アプリはloopbackの `127.0.0.1:8790` だけでlistenし、外部公開はNginx経由に限定します。

```bash
sudo nginx -t
sudo systemctl reload nginx
curl --fail https://<本番ドメイン>/health
curl --fail https://<本番ドメイン>/ready
```

設定例はHSTS、CSP、`frame-ancestors 'none'`、nosniff、Referrer-Policy、同一origin、11MBのrequest上限を設定します。SSEのためproxy bufferingを無効にしています。

## 5. バックアップと復元訓練

PostgreSQLとアップロード画像は同じ復元点として扱います。暗号化・世代管理が可能なrestic等へ保存し、バックアップ側も実時間で90日を超えないよう削除します。restic repository passwordはrootだけが読めるpassword fileへ置き、backup repository自体を暗号化します。平文stageは暗号化された一時filesystem上に作り、成功・失敗を問わず消去します。

```bash
set -euo pipefail
umask 077
staging="$(mktemp -d /secure-staging/zeta.XXXXXX)"
case "$staging" in
  /secure-staging/zeta.*) ;;
  *) echo "unexpected staging path" >&2; exit 1 ;;
esac
cleanup() {
  find "$staging" -type f -exec shred -u {} + 2>/dev/null || true
  rm -rf "$staging"
}
trap cleanup EXIT HUP INT TERM

export PGSERVICEFILE="$staging/pg_service.conf"
export PGSERVICE=zeta_backup
export PGPASSFILE="$staging/pgpass"
node <<'NODE'
const fs = require("node:fs");
const connection = new URL(process.env.DATABASE_URL);
const host = connection.hostname;
const port = connection.port || "5432";
const database = decodeURIComponent(connection.pathname.replace(/^\//, ""));
const user = decodeURIComponent(connection.username);
const password = decodeURIComponent(connection.password);
const sslmode = connection.searchParams.get("sslmode") || "prefer";
const escapePgpass = (value) => value.replace(/([:\\])/g, "\\$1");
fs.writeFileSync(process.env.PGSERVICEFILE, [
  "[zeta_backup]",
  `host=${host}`,
  `port=${port}`,
  `dbname=${database}`,
  `user=${user}`,
  `sslmode=${sslmode}`,
  "",
].join("\n"), { mode: 0o600 });
fs.writeFileSync(process.env.PGPASSFILE, [
  host,
  port,
  database,
  user,
  password,
].map(escapePgpass).join(":") + "\n", { mode: 0o600 });
NODE
chmod 0600 "$PGSERVICEFILE" "$PGPASSFILE"
unset DATABASE_URL

pg_dump --format=custom --schema=zeta > "$staging/zeta.dump"
tar -C /var/lib/l4-zeta -cf "$staging/zeta-uploads.tar" uploads
restic backup "$staging/zeta.dump" "$staging/zeta-uploads.tar"

cutoff="$(date -u -d '90 days ago' +%s)"
restic snapshots --json |
  jq -r '.[] | [.id, .time] | @tsv' |
  while IFS=$'\t' read -r snapshot_id snapshot_time; do
    snapshot_epoch="$(date -u -d "$snapshot_time" +%s)"
    if test -n "$snapshot_id" && test "$snapshot_epoch" -lt "$cutoff"; then
      restic forget --prune "$snapshot_id"
    fi
  done
```

`--keep-within 90d`だけには依存しません。バックアップが停止した場合でも最後のsnapshotが作成時刻から90日を超えて残らないよう、毎回「現在時刻 - 90日」と各snapshot時刻を比較します。`shred`が完全消去を保証できないSSD/CoW環境では、`/secure-staging`自体を一時暗号化volumeにして処理後に鍵を破棄します。

このbackup blockは、`/etc/l4-discordbot/zeta-web.env`をEnvironmentFileとして読み込むroot専用systemd unitから実行します。`DATABASE_URL`を`pg_dump`のargvへ渡さず、接続情報とpasswordはmode 0600の一時`PGSERVICEFILE`/`PGPASSFILE`へ分離します。これにより、実行中の`ps`や`/proc/<pid>/cmdline`へ接続URIを露出しません。一時fileは上記`trap cleanup`で必ず消去します。

復元訓練は隔離DB・隔離ディレクトリで実施します。

```bash
createdb zeta_restore_drill
pg_restore --clean --if-exists --dbname=zeta_restore_drill /secure-restore/zeta.dump
mkdir -p /secure-restore/uploads
tar -C /secure-restore -xf /secure-restore/zeta-uploads.tar
```

訓練ではmigration version、ユーザー/room/asset件数、承認済み画像のhash、`/ready` を確認し、日時と結果を監査記録へ残します。本番DBへ上書き復元しません。

## 6. 90日保持と定期ジョブ

本人の削除要求は通常画面から即時非表示になり、`purge_after` 到達後に物理削除されます。毎日、まずdry-run、次に実行を行い、失敗ファイルretry queueを監視します。

```bash
sudo systemd-run --wait --pipe --uid=l4-zeta \
  --property=EnvironmentFile=/etc/l4-discordbot/zeta-web.env \
  --working-directory=/opt/l4-discordbot \
  /usr/bin/npm run zeta:retention:dry-run
sudo systemd-run --wait --pipe --uid=l4-zeta \
  --property=EnvironmentFile=/etc/l4-discordbot/zeta-web.env \
  --working-directory=/opt/l4-discordbot \
  /usr/bin/npm run zeta:retention:run
```

systemd timerまたは同等のschedulerで実行し、期限切れsession、論理削除データ、画像、暗号化バックアップが90日を超えないことを月次確認します。purge前後の件数だけを記録し、会話本文や秘密情報はログへ出しません。

## 7. 更新とロールバック

更新前に、現在のrelease、DB migration version、バックアップ復元可否を記録します。新releaseで `npm ci`、`zeta:build`、`zeta:migrate` を実行し、health/readyとOAuth、ロール剥奪、SSEをsmoke testします。

ロールバックは次の順で行います。

1. `systemctl stop l4-zeta-web`
2. migration version 7より前へ戻す場合、`model_key = 'sniffy'` のroomがないことを確認する。存在する場合は所有者の選択でFlash/Proへ変更するか、旧releaseへのrollbackを中止する
3. アプリを直前の検証済みreleaseへ戻す
4. migrationが後方互換ならDBを戻さず起動する
5. 非互換migrationの場合だけ、停止状態で検証済みバックアップを復元する
5. upload snapshotとDBの復元点を一致させる
6. 起動後に `/health`、`/ready`、OWNER/一般ユーザー認可を確認する

自動的なdown migrationは行いません。データ損失を伴う可能性があるため、復元判断はOWNERとDB管理者が承認します。

## 8. 公開前チェック

- Discord OAuthのlocalhost、本番HTTPS callback、state/PKCE、logoutを確認する。
- 対象外ギルド、ロールなし、ロール剥奪、OWNER bypass、停止ユーザーを確認する。
- Nginx経由でPC 1440px相当・スマホ390px相当、キーボード、screen reader、offline/cancelled表示を確認する。
- DeepSeekの最新API規約、利用可能model ID、成人向け出力の可否、データ処理条件を公開直前に公式資料で再確認する。
- `deepseek-v4-flash` / `deepseek-v4-pro` が提供されない、拒否される、または規約上利用不可の場合は公開を止める。代替モデルや迂回処理へ自動fallbackしない。
- 実Discord OAuthと実DeepSeek APIのsmokeは秘密情報を安全に設定できる環境でだけ行い、prompt/response本文をログへ残さない。
