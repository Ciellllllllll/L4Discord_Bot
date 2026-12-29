# 日本語解析ワーカーの起動と運用

日本語解析ワーカーは、Botとは別のコンテナまたはプロセスで動くGo製のHTTPサーバーです。本番では[docker-compose.yml](../docker-compose.yml)の独立した`japanese-worker`コンテナとして動き、Botは`http://japanese-worker:8787`へ接続します。ローカル開発では、手動で起動したワーカーへ`http://127.0.0.1:8787`で接続します。通信形式は[API仕様](japanese-worker-contract.md)を参照してください。

## Docker Composeでの起動（本番）

リポジトリの[Dockerfile](../Dockerfile)はBotのイメージだけを作り、日本語解析ワーカーは含みません。ワーカーは[workers/japanese-worker/Dockerfile](../workers/japanese-worker/Dockerfile)で独立したイメージにし、[docker-compose.yml](../docker-compose.yml)の`japanese-worker`サービスとして起動します。

- `japanese-worker`は`japanese-net`（`internal: true`）でBotとだけ通信し、外部への通信経路を持ちません。ホストへのポート公開もありません。
- コンテナは読み取り専用ファイルシステム、全ケーパビリティ削除、`no-new-privileges`、CPU 1.0・メモリ 768m（スワップ上限も同じ）・プロセス数 64 の上限、`init: true`、停止猶予 10 秒で動きます。イメージは非root（uid 65532）で動き、`GOMEMLIMIT=580MiB`を設定しています。
- ComposeはBotの`JAPANESE_WORKER_URL`と`PRODUCTION_JAPANESE_WORKER_URL`を`http://japanese-worker:8787`に設定します。
- イメージは`JAPANESE_WORKER_ADDR=0.0.0.0:8787`と`JAPANESE_WORKER_ALLOW_NON_LOOPBACK=1`を既定値にしています。稼働確認はイメージ内の`/japanese-worker -healthcheck`で行います。このコマンドは`JAPANESE_WORKER_ADDR`のポートを使い、未指定アドレス（`0.0.0.0`や`[::]`）はループバックへ読み替えて（`[::]`は`::1`を試し、使えなければ`127.0.0.1`も試す）、合計3秒以内に`/health`のHTTP 200と`{"ok":true}`を確認します。
- Composeのhealthcheckは15秒ごと・タイムアウト5秒・3回失敗で異常とし、`start_period`は15秒です。異常終了時はDockerの`restart: unless-stopped`で再起動します。`unhealthy`になっただけでは自動再起動しないため、必要に応じて手動で対応します。

本番の配備は[.github/workflows/deploy-release.yml](../.github/workflows/deploy-release.yml)が`v*.*.*`タグのpushで行います。master上のCI成功を確認してから、Bot・`japanese-worker`・`media-worker`のイメージを同じコミットSHAのタグでビルド・公開します（同じタグのイメージが既にあれば再利用します）。VPSでは3サービスを新しいイメージで起動し、各コンテナのhealthcheckと安定性を確認します。失敗した場合は前の版へ戻し、前の版に無いワーカーは停止・削除します。

Composeは`JAPANESE_WORKER_ENABLED`と`PRODUCTION_JAPANESE_WORKER_ENABLED`を既定で`1`に設定します。本番（`BOT_PROFILE=production`）で利用を無効にする場合は、Compose用の環境変数ファイル（本番は`/etc/l4discord/l4discord-compose.env`）で`PRODUCTION_JAPANESE_WORKER_ENABLED=0`にしてください。Botの`.env`だけを変更しても、Composeの`environment`に指定された値が優先されます。

ユーザー辞書を使う場合、ワーカーは`JAPANESE_WORKER_USER_DICT_PATH`を直接読みます。Botの`.env`は`japanese-worker`コンテナへ渡されません（`docker-compose.yml`で`env_file`を指定しているのは`bot`サービスだけです）。Botの`.env`に`JAPANESE_WORKER_USER_DICT_PATH`を書いてもワーカーには効かないため、ユーザー辞書を使う場合はリポジトリの[docker-compose.yml](../docker-compose.yml)の`japanese-worker`サービスへ次のように環境変数と読み取り専用のマウントを追加し、辞書ファイルだけを渡してください。`data/production`全体はマウントしません。配備時はVPS上で`git checkout --force --detach`が実行されるため、VPS上で`docker-compose.yml`を直接編集せず、リポジトリの`docker-compose.yml`を変更してリリースします。

`japanese-worker`は`distroless/static-debian12:nonroot`（uid 65532）で動くため、辞書ファイルにはuid 65532から読み取れる権限（例: `0644`、所有者がuid 65532でない`0600`は不可）が必要です。辞書を読めないとワーカーが起動に失敗し、配備の健全性判定に失敗してリリース全体が前の版へ戻されます。

```yaml
japanese-worker:
  environment:
    JAPANESE_WORKER_USER_DICT_PATH: /data/userdic.csv
  volumes:
    - type: bind
      source: /path/to/host/userdic.csv
      target: /data/userdic.csv
      read_only: true
```

Compose全体の設定は[PostgreSQLとBotの運用](postgres-migration.md)を参照してください。

## Botの解析設定

ワーカーを利用するかと、各機能が使う解析方法は別々に設定します。次の例は、ワーカーを利用し、定型詩の検出と語彙学習機能で利用する設定です。各機能のサーバー・チャンネルごとの有効設定も別途必要になります。

```dotenv
JAPANESE_WORKER_ENABLED=1
JAPANESE_WORKER_URL=http://127.0.0.1:8787
JAPANESE_WORKER_TIMEOUT_MS=1500
SENRYU_DETECTOR_MODE=go-worker
SENRYU_WORKER_FALLBACK_ENABLED=1
SENRYU_WORKER_FALLBACK_ON_NO_MATCH=0
PACCHI_LEARNING_ANALYZER=go-worker
PACCHI_PATTERN_LEARNING_ENABLED=1
PACCHI_GENERATION_MODE=mixed
```

本番のComposeではBotの`JAPANESE_WORKER_URL`と`PRODUCTION_JAPANESE_WORKER_URL`が`http://japanese-worker:8787`に固定されるため、URLを別途指定する必要はありません。次の既定値は、Composeによる上書き前の[Bot設定](../src/core/config.ts)の値です。

| 設定 | 既定値 | 意味 |
| --- | --- | --- |
| `JAPANESE_WORKER_ENABLED` | `0` | Botからワーカーを利用する機能を有効にする |
| `JAPANESE_WORKER_URL` | `http://127.0.0.1:8787` | ワーカーの接続先 |
| `JAPANESE_WORKER_TIMEOUT_MS` | `1500` | 通信の待ち時間（100〜30,000ミリ秒） |
| `SENRYU_DETECTOR_MODE` | `kuromoji` | 定型詩の解析方法。ワーカーを使う場合は`go-worker` |
| `SENRYU_WORKER_FALLBACK_ENABLED` | `1` | ワーカーが無効、または通信に失敗した場合にkuromojiで解析する |
| `SENRYU_WORKER_FALLBACK_ON_NO_MATCH` | `0` | ワーカーが候補なしを返した場合にkuromojiで再解析する |
| `PACCHI_LEARNING_ANALYZER` | `kuromoji` | ワーカーによる語彙学習を使う場合は`go-worker` |
| `PACCHI_PATTERN_LEARNING_ENABLED` | `0` | ワーカーの解析結果から文型も学習する |
| `PACCHI_GENERATION_MODE` | `template` | `template`、`slot-template`、`learned-pattern`、`mixed`、`tiny-ai`から選択する |

`JAPANESE_WORKER_ENABLED`が未設定か空文字列の場合だけ、短い別名の`WORKER_ENABLED`を参照します。表の設定には、`BOT_PROFILE`に応じた`PRODUCTION_`または`DEBUG_`付きの値が優先されます。

定型詩の検出では、通信失敗時と候補なしの場合でフォールバック（別の解析方法による代替処理）を個別に制御します。ワーカーが候補を返した場合は、kuromoji用のjs-haiku検証とAI審査を実行しません。ワーカーが停止している場合でも、Botは起動して他の機能を提供します。この場合、定型詩の検出はフォールバック設定に従い、ワーカーが必要な語彙学習は動作しません。

## ローカルでのビルドと手動起動

ローカル開発では、ワーカーを手動で起動し、Botの`.env`などに`JAPANESE_WORKER_ENABLED=1`と`JAPANESE_WORKER_URL=http://127.0.0.1:8787`を設定して接続します。

ローカルでビルドする場合は、[go.mod](../workers/japanese-worker/go.mod)が指定するGo 1.26に対応するツールチェーンを用意します。Windowsではリポジトリのルートから次を実行します。

```powershell
Set-Location workers/japanese-worker
go build -o japanese-worker.exe .
.\japanese-worker.exe
```

Linuxでは次を実行します。

```bash
cd workers/japanese-worker
go build -o japanese-worker .
./japanese-worker
```

開発時はどちらのOSでも同じディレクトリで`go run .`を使えます。別のターミナルから次を実行し、`{"ok":true}`が返ることを確認してください。Windows PowerShellでは`curl`の代わりに`curl.exe`を使えます。

```bash
curl --fail http://127.0.0.1:8787/health
```

手動起動時の待ち受け先は`JAPANESE_WORKER_ADDR`（既定値`127.0.0.1:8787`）、任意のユーザー辞書は`JAPANESE_WORKER_USER_DICT_PATH`、ループバック以外の待ち受けの許可は`JAPANESE_WORKER_ALLOW_NON_LOOPBACK`（`1`または`true`）で指定します。これらはワーカーが直接読む環境変数なので、`PRODUCTION_`や`DEBUG_`を付けません。ワーカーは既定ではループバック以外の待ち受け先を拒否します。`-healthcheck`を付けて起動すると、通常のサーバーは起動せず、`/health`の確認だけを行って終了します。

## ローカルでの検証

Bot側の設定と通信処理は、リポジトリのルートから確認できます。

```sh
mise exec -- node --import tsx --test src/core/config.spec.ts src/features/japaneseAnalysis/japaneseAnalysisClient.spec.ts
```

ワーカーの処理はGoのテストで確認できます。

```bash
cd workers/japanese-worker
go test ./...
```

これらのテストだけでは、コンテナ環境での起動やDiscord上の返信までは確認できません。導入先の環境では稼働確認に加え、対象チャンネルで定型詩の検出と語彙学習が動作することを確かめてください。
