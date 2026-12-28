# 日本語解析ワーカーの起動と運用

日本語解析ワーカーは、Botと同じホスト内で動くGo製のHTTPプロセスです。Botから自動で起動する方法と、あらかじめ別プロセスとして起動しておく方法があります。通信形式は[API仕様](japanese-worker-contract.md)を参照してください。

## Docker Composeでの起動

リポジトリの[Dockerfile](../Dockerfile)はGo 1.26でワーカーをビルドし、Node.js 22のBotイメージに同梱します。[docker-compose.yml](../docker-compose.yml)はワーカーの起動を既定で有効にしており、Botコンテナ内の`http://127.0.0.1:8787`へ接続します。ワーカー専用のコンテナや公開ポートは不要です。

Composeは`PRODUCTION_JAPANESE_WORKER_ENABLED`も既定で`1`に設定します。起動を無効にする場合は、Composeへ渡す環境変数でこの値を`0`にしてください。Botの`.env`だけを変更しても、Composeの`environment`に指定された値が優先されます。

ユーザー辞書を使う場合は、Botの`.env`に`JAPANESE_WORKER_USER_DICT_PATH`を指定します。ホスト側でマウントした`data/production/userdic.csv`を使う場合、コンテナ内では`/app/data/production/userdic.csv`と指定します。辞書の読み込みに失敗するとワーカーは起動しません。

Compose全体の設定は[PostgreSQLとBotの運用](postgres-migration.md)を参照してください。

## Botの解析設定

ワーカーの起動と、各機能が使う解析方法は別々に設定します。次の例は、ワーカーを起動し、定型詩の検出と語彙学習機能で利用する設定です。各機能のサーバー・チャンネルごとの有効設定も別途必要になります。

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

次の既定値は、Composeによる上書き前の[Bot設定](../src/core/config.ts)の値です。

| 設定 | 既定値 | 意味 |
| --- | --- | --- |
| `JAPANESE_WORKER_ENABLED` | `0` | Botによるワーカーの起動管理と利用を有効にする |
| `JAPANESE_WORKER_URL` | `http://127.0.0.1:8787` | ワーカーの接続先 |
| `JAPANESE_WORKER_TIMEOUT_MS` | `1500` | 通信の待ち時間（100〜30,000ミリ秒） |
| `SENRYU_DETECTOR_MODE` | `kuromoji` | 定型詩の解析方法。ワーカーを使う場合は`go-worker` |
| `SENRYU_WORKER_FALLBACK_ENABLED` | `1` | ワーカーが無効、または通信に失敗した場合にkuromojiで解析する |
| `SENRYU_WORKER_FALLBACK_ON_NO_MATCH` | `0` | ワーカーが候補なしを返した場合にkuromojiで再解析する |
| `PACCHI_LEARNING_ANALYZER` | `kuromoji` | ワーカーによる語彙学習を使う場合は`go-worker` |
| `PACCHI_PATTERN_LEARNING_ENABLED` | `0` | ワーカーの解析結果から文型も学習する |
| `PACCHI_GENERATION_MODE` | `template` | `template`、`slot-template`、`learned-pattern`、`mixed`、`tiny-ai`から選択する |

`JAPANESE_WORKER_ENABLED`が未設定か空文字列の場合だけ、短い別名の`WORKER_ENABLED`を参照します。表の設定には、`BOT_PROFILE`に応じた`PRODUCTION_`または`DEBUG_`付きの値が優先されます。

定型詩の検出では、通信失敗時と候補なしの場合でフォールバック（別の解析方法による代替処理）を個別に制御します。ワーカーが候補を返した場合は、kuromoji用のjs-haiku検証とAI審査を実行しません。ワーカーそのものが起動に失敗した場合も、Botはエラーをログへ記録して起動を続けます。この場合、定型詩の検出はフォールバック設定に従い、ワーカーが必要な語彙学習は動作しません。

## Botが管理するプロセス

Botは起動時に`/health`を確認します。既に正常なワーカーが応答する場合はそのまま利用し、Botの終了時にも停止しません。

応答がない場合は、OSに対応した次のバイナリを探します。存在しなければ`workers/japanese-worker`を作業ディレクトリとして`go run .`を実行します。

| OS | バイナリの場所 |
| --- | --- |
| Windows | `workers/japanese-worker/japanese-worker.exe` |
| Linuxなど | `workers/japanese-worker/japanese-worker` |

Botは`JAPANESE_WORKER_URL`のホスト名とポートから`JAPANESE_WORKER_ADDR`を設定し、子プロセスへ渡します。ワーカーはループバック以外の待ち受け先を拒否してHTTPで待ち受けるため、通常は既定のURLを使ってください。

起動後は最大120回稼働を確認し、各確認の後に500ミリ秒待ちます。各要求にも待ち時間があるため、起動確認全体の上限は60秒固定ではありません。Botは終了時に、自分が起動した子プロセスへ停止シグナルを送ります。子プロセスが5秒で終了しなければ強制終了シグナルを送ります。

稼働中にワーカーが終了した場合、Botは5秒待ってからワーカーだけを再起動します。再起動は連続5回までで、上限に達するとログへ記録して自動再起動を止めます。60秒以上正常に動いた後の終了では、回数を数え直します。自動再起動の対象は、Botが自分で起動し、一度正常に応答したワーカーだけです。Botの起動時にワーカーが起動できなかった場合や、上限に達した場合は、原因を直してからBotを再起動してください。

## ローカルでのビルドと手動起動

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

手動起動時の待ち受け先は`JAPANESE_WORKER_ADDR`、任意のユーザー辞書は`JAPANESE_WORKER_USER_DICT_PATH`で指定します。これらはワーカーが直接読む環境変数なので、`PRODUCTION_`や`DEBUG_`を付けません。

## systemdでワーカーを常駐させる場合

Docker Composeを使わず、ホスト上のBotから外部ワーカーへ接続する構成では、次のようなサービス定義を用意できます。配置先と実行ユーザーは自分の環境に合わせて変更してください。Botにワーカーの起動を任せる場合、このサービスは不要です。

```ini
[Unit]
Description=Japanese Analysis Worker
After=network.target

[Service]
Type=simple
User=botuser
WorkingDirectory=/path/to/repo/workers/japanese-worker
Environment=JAPANESE_WORKER_ADDR=127.0.0.1:8787
# 任意のユーザー辞書を使う場合だけ指定します。
# Environment=JAPANESE_WORKER_USER_DICT_PATH=/path/to/repo/data/production/userdic.csv
ExecStart=/path/to/repo/workers/japanese-worker/japanese-worker
Restart=always
RestartSec=5
NoNewPrivileges=true

[Install]
WantedBy=multi-user.target
```

## ローカルでの検証

Bot側の設定と通信処理は、リポジトリのルートから確認できます。

```sh
mise exec -- npx tsx src/features/japaneseAnalysis/japaneseAnalysisClient.spec.ts
mise exec -- npx tsx src/features/japaneseAnalysis/japaneseWorkerProcess.spec.ts
```

ワーカーの処理はGoのテストで確認できます。

```bash
cd workers/japanese-worker
go test ./...
```

これらのテストだけでは、コンテナ環境での起動やDiscord上の返信までは確認できません。導入先の環境では稼働確認に加え、対象チャンネルで定型詩の検出と語彙学習が動作することを確かめてください。
