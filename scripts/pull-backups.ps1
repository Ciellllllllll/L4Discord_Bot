# VPS のバックアップを、この PC へコピーする。
# VPS から家庭内の PC へは接続できないため、PC 側から SSH で取りに行く。
# Windows のタスク スケジューラから毎日実行する。Windows PowerShell 5.1 でも動く書き方にしている。
#
# - まだ無いファイルだけをコピーし、SHA-256 が一致したものだけを正式な名前にする。
# - PC 側の古い世代は消さない。VPS 側で世代整理された後も残すため。
# - コピーには .env の秘密情報が含まれるため、保存先をほかの人と共有しない。
param(
  [string]$Destination = 'D:\Bot-Backup',
  [string]$SshHost = 'conoha-root'
)

Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'
$logFile = Join-Path $Destination 'pull-backups.log'
$sshOptions = @('-o', 'BatchMode=yes', '-o', 'ConnectTimeout=20', '-o', 'ServerAliveInterval=30')

function Write-Log([string]$Message) {
  $line = '{0} {1}' -f (Get-Date -Format 'yyyy-MM-dd HH:mm:ss'), $Message
  Add-Content -LiteralPath $logFile -Value $line -Encoding UTF8
  Write-Output $line
}

function Invoke-Remote([string]$Command) {
  $output = & ssh.exe @sshOptions $SshHost $Command
  if ($LASTEXITCODE -ne 0) {
    throw "ssh failed with exit code $LASTEXITCODE"
  }
  return $output
}

try {
  if (-not (Test-Path -LiteralPath $Destination -PathType Container)) {
    throw "destination folder is missing: $Destination"
  }

  # 作成途中のファイルは名前が backup- で始まらないため、一覧に入らない。
  $listCommand = "find /opt/backups/l4-discordbot -maxdepth 1 -type f -name 'backup-*.tar.gz' -printf 'app-data/%f %p\n' && " +
    "find /var/backups/postgresql/l4 -mindepth 2 -maxdepth 2 -type f -path '*/backup-*/*' -printf 'postgres/%P %p\n'"
  $missing = @()
  # 1行だけの結果は文字列に変わるため、呼び出し側で配列にする。
  $listed = @(Invoke-Remote $listCommand)
  if ($listed.Count -eq 0) {
    throw 'no backups were found on the VPS'
  }
  foreach ($entry in $listed) {
    if ($entry -notmatch '^(?<relative>(app-data|postgres)/[A-Za-z0-9.+_/-]+) (?<remote>/[A-Za-z0-9.+_/-]+)$') {
      throw "unexpected backup path: $entry"
    }
    $local = Join-Path $Destination ($Matches.relative -replace '/', '\')
    if (-not (Test-Path -LiteralPath $local)) {
      $missing += [pscustomobject]@{ Relative = $Matches.relative; Remote = $Matches.remote; Local = $local }
    }
  }

  foreach ($file in $missing) {
    New-Item -ItemType Directory -Force -Path (Split-Path -Parent $file.Local) | Out-Null
    $partial = "$($file.Local).partial"
    & scp.exe -q @sshOptions "${SshHost}:$($file.Remote)" $partial
    if ($LASTEXITCODE -ne 0) {
      throw "scp failed with exit code ${LASTEXITCODE}: $($file.Relative)"
    }

    $expected = (@(Invoke-Remote "sha256sum $($file.Remote)")[0] -split ' ')[0]
    $actual = (Get-FileHash -LiteralPath $partial -Algorithm SHA256).Hash
    if ($actual -ne $expected) {
      throw "checksum mismatch: $($file.Relative)"
    }
    Move-Item -LiteralPath $partial -Destination $file.Local
  }

  Write-Log "ok: copied $($missing.Count) new files, $($listed.Count) files on the VPS"
} catch {
  Write-Log "FAILED: $($_.Exception.Message)"
  exit 1
}
