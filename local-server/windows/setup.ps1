<#
.SYNOPSIS
  Install the Housemind local server on Windows. UNTESTED on a real Windows machine.

.DESCRIPTION
  1. Creates the Python venv and installs psycopg.
  2. Creates the Postgres database (if missing) and loads schema\bootstrap.sql.
  3. Registers a Task Scheduler task that starts the server at logon, and starts it now.
  4. Points the plugin at the server: merges apiUrl (and autoupdate=false) into
     %USERPROFILE%\.deeplake\credentials.json without dropping other keys.

  Re-running is safe. Needs PostgreSQL from the EDB installer
  (https://www.postgresql.org/download/windows/) and Python 3.10+ (python.org or
  the Microsoft Store). The postgres password you chose in the installer is
  stored in %APPDATA%\postgresql\pgpass.conf, the file libpq reads, so the
  server never needs it in plain text on its command line.

.EXAMPLE
  powershell -ExecutionPolicy Bypass -File .\windows\setup.ps1
  powershell -ExecutionPolicy Bypass -File .\windows\setup.ps1 -Database mydb -Port 8790 -PgUser postgres
#>
param(
  [string]$Database = "housemind",
  [int]$Port = 8787,
  [string]$PgUser = "postgres",
  [string]$PgHost = "127.0.0.1",
  [int]$PgPort = 5432
)

$ErrorActionPreference = "Stop"
$ServerDir = Split-Path -Parent $PSScriptRoot
$TaskName = "Housemind local server"
$Log = Join-Path $ServerDir "housemind-server.log"

function Find-PgBin {
  $psql = Get-Command psql.exe -ErrorAction SilentlyContinue
  if ($psql) { return Split-Path -Parent $psql.Source }
  $candidates = Get-ChildItem "$env:ProgramFiles\PostgreSQL\*\bin\psql.exe" -ErrorAction SilentlyContinue |
    Sort-Object { [int]($_.Directory.Parent.Name -replace '\D', '') } -Descending
  if ($candidates) { return $candidates[0].DirectoryName }
  throw "psql.exe not found. Install PostgreSQL from https://www.postgresql.org/download/windows/"
}

function Find-Python {
  foreach ($cmd in @("py", "python")) {
    $found = Get-Command $cmd -ErrorAction SilentlyContinue
    if ($found) {
      if ($cmd -eq "py") { return @($found.Source, "-3") }
      return @($found.Source)
    }
  }
  throw "Python not found. Install Python 3.10+ from https://www.python.org/downloads/windows/"
}

$PgBin = Find-PgBin
$Psql = Join-Path $PgBin "psql.exe"
$Createdb = Join-Path $PgBin "createdb.exe"
$PgArgs = @("-h", $PgHost, "-p", "$PgPort", "-U", $PgUser)

Write-Host "==> postgres password (pgpass.conf)"
$PgPassDir = Join-Path $env:APPDATA "postgresql"
$PgPass = Join-Path $PgPassDir "pgpass.conf"
$Prefix = "${PgHost}:${PgPort}:*:${PgUser}:"
$HasEntry = (Test-Path $PgPass) -and (Select-String -Path $PgPass -SimpleMatch $Prefix -Quiet)
if (-not $HasEntry) {
  $Secure = Read-Host "Password for Postgres user '$PgUser'" -AsSecureString
  $Plain = [Runtime.InteropServices.Marshal]::PtrToStringAuto(
    [Runtime.InteropServices.Marshal]::SecureStringToBSTR($Secure))
  # pgpass escapes ':' and '\' with a backslash.
  $Escaped = $Plain -replace '\\', '\\' -replace ':', '\:'
  New-Item -ItemType Directory -Force -Path $PgPassDir | Out-Null
  Add-Content -Path $PgPass -Value "$Prefix$Escaped" -Encoding ASCII
}

Write-Host "==> venv"
$Python = Find-Python
$VenvPython = Join-Path $ServerDir ".venv\Scripts\python.exe"
$VenvPythonw = Join-Path $ServerDir ".venv\Scripts\pythonw.exe"
if (-not (Test-Path $VenvPython)) {
  $PyExe, $PyArgs = $Python
  $PyArgs = @($PyArgs) + @("-m", "venv", (Join-Path $ServerDir ".venv")) | Where-Object { $_ }
  & $PyExe @PyArgs
  if ($LASTEXITCODE -ne 0) { throw "venv creation failed" }
}
& $VenvPython -m pip install --quiet -r (Join-Path $ServerDir "requirements.txt")
if ($LASTEXITCODE -ne 0) { throw "pip install failed" }

Write-Host "==> database $Database"
$Exists = & $Psql @PgArgs -d postgres -tAc "SELECT 1 FROM pg_database WHERE datname = '$Database'"
if ($LASTEXITCODE -ne 0) { throw "cannot connect to Postgres as $PgUser@${PgHost}:$PgPort" }
if ("$Exists".Trim() -ne "1") {
  & $Createdb @PgArgs $Database
  if ($LASTEXITCODE -ne 0) { throw "createdb failed" }
}
& $Psql @PgArgs -q -v ON_ERROR_STOP=1 -f (Join-Path $ServerDir "schema\bootstrap.sql") $Database
if ($LASTEXITCODE -ne 0) { throw "bootstrap.sql failed" }

Write-Host "==> scheduled task '$TaskName' on port $Port"
$Dsn = "dbname=$Database user=$PgUser host=$PgHost port=$PgPort"
$RunServer = Join-Path $ServerDir "windows\run_server.py"
$Arguments = "`"$RunServer`" --dsn `"$Dsn`" --port $Port --log `"$Log`""
$Action = New-ScheduledTaskAction -Execute $VenvPythonw -Argument $Arguments -WorkingDirectory $ServerDir
$Trigger = New-ScheduledTaskTrigger -AtLogOn -User "$env:USERDOMAIN\$env:USERNAME"
$Settings = New-ScheduledTaskSettingsSet -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries `
  -ExecutionTimeLimit ([TimeSpan]::Zero) -RestartCount 999 -RestartInterval (New-TimeSpan -Minutes 1)
$Principal = New-ScheduledTaskPrincipal -UserId "$env:USERDOMAIN\$env:USERNAME" -LogonType Interactive -RunLevel Limited
Register-ScheduledTask -TaskName $TaskName -Action $Action -Trigger $Trigger -Settings $Settings `
  -Principal $Principal -Force | Out-Null
Stop-ScheduledTask -TaskName $TaskName -ErrorAction SilentlyContinue
Start-ScheduledTask -TaskName $TaskName

Write-Host "==> waiting for the server"
$Url = "http://127.0.0.1:$Port/workspaces/default/tables"
$Up = $false
for ($i = 0; $i -lt 50; $i++) {
  try { Invoke-RestMethod -Uri $Url -TimeoutSec 2 | Out-Null; $Up = $true; break } catch { Start-Sleep -Milliseconds 200 }
}
if (-not $Up) { throw "server did not answer on port $Port; see $Log" }

Write-Host "==> pointing the plugin at http://127.0.0.1:$Port"
& $VenvPython (Join-Path $ServerDir "scripts\configure_plugin.py") --api-url "http://127.0.0.1:$Port"
if ($LASTEXITCODE -ne 0) { throw "configure_plugin.py failed" }

Write-Host "Done. Start a new Claude Code session; memory lands in database '$Database'."
