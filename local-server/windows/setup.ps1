<#
.SYNOPSIS
  Install the Housemind local server on Windows. UNTESTED on a real Windows machine.

.DESCRIPTION
  1. Creates the Python venv and installs psycopg.
  2. Creates a dedicated non-superuser Postgres role (NOSUPERUSER NOCREATEROLE
     NOCREATEDB) with a random password and a database it owns, and loads
     schema\bootstrap.sql as that role. The server connects as this role, so it
     cannot use superuser features such as COPY ... TO PROGRAM.
  3. Generates the server's bearer token (%USERPROFILE%\.housemind\server.json)
     and points the plugin at the server with it: merges apiUrl, token and
     autoupdate=false into %USERPROFILE%\.deeplake\credentials.json without
     dropping other keys.
  4. Installs the embedding runtime into %USERPROFILE%\.hivemind\embed-deps and
     turns semantic recall on (skip with -SkipEmbeddings). Needs Node.js on PATH.
  5. Registers a Task Scheduler task that starts the server at logon, and starts it now.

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
  [string]$Role = "housemind",
  [string]$PgHost = "127.0.0.1",
  [int]$PgPort = 5432,
  [switch]$SkipEmbeddings,
  # Non-interactive runs (CI): the postgres password, instead of a prompt.
  [string]$PgPassword = "",
  # Start the server for this session only, without a Task Scheduler entry
  # (CI runners have no interactive logon for the task to run in).
  [switch]$NoScheduledTask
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
  if ($PgPassword) {
    $Plain = $PgPassword
  } else {
    $Secure = Read-Host "Password for Postgres user '$PgUser'" -AsSecureString
    $Plain = [Runtime.InteropServices.Marshal]::PtrToStringAuto(
      [Runtime.InteropServices.Marshal]::SecureStringToBSTR($Secure))
  }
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

Write-Host "==> role $Role and database $Database"
function Invoke-Admin([string]$Sql) {
  $out = & $Psql @PgArgs -d postgres -tAc $Sql
  if ($LASTEXITCODE -ne 0) { throw "psql as $PgUser failed: $Sql" }
  return "$out".Trim()
}
$RolePrefix = "${PgHost}:${PgPort}:*:${Role}:"
if ((Invoke-Admin "SELECT 1 FROM pg_roles WHERE rolname = '$Role'") -ne "1") {
  # Alphanumeric only, so it needs no quoting in SQL or escaping in pgpass.
  $Bytes = New-Object byte[] 24
  [Security.Cryptography.RandomNumberGenerator]::Create().GetBytes($Bytes)
  $RolePassword = ([Convert]::ToBase64String($Bytes) -replace '[^A-Za-z0-9]', '')
  Invoke-Admin "CREATE ROLE `"$Role`" LOGIN PASSWORD '$RolePassword' NOSUPERUSER NOCREATEROLE NOCREATEDB NOREPLICATION NOBYPASSRLS" | Out-Null
  # Drop any stale entry for this role, then record the new password.
  if (Test-Path $PgPass) {
    (Get-Content $PgPass) | Where-Object { -not $_.StartsWith($RolePrefix) } | Set-Content $PgPass -Encoding ASCII
  }
  Add-Content -Path $PgPass -Value "$RolePrefix$RolePassword" -Encoding ASCII
} elseif (-not ((Test-Path $PgPass) -and (Select-String -Path $PgPass -SimpleMatch $RolePrefix -Quiet))) {
  throw "role $Role exists but $PgPass has no password for it; add a line '$RolePrefix<password>'"
}
if ((Invoke-Admin "SELECT rolsuper FROM pg_roles WHERE rolname = '$Role'") -ne "f") {
  throw "role $Role is a superuser; pass -Role with another name"
}
if ((Invoke-Admin "SELECT 1 FROM pg_database WHERE datname = '$Database'") -ne "1") {
  & $Createdb @PgArgs -O $Role $Database
  if ($LASTEXITCODE -ne 0) { throw "createdb failed" }
  Invoke-Admin "REVOKE ALL ON DATABASE `"$Database`" FROM PUBLIC" | Out-Null
}
if ((Invoke-Admin "SELECT pg_get_userbyid(datdba) FROM pg_database WHERE datname = '$Database'") -ne $Role) {
  throw "database $Database exists but is not owned by $Role; pass -Database with another name"
}
& $Psql -h $PgHost -p "$PgPort" -U $Role -q -v ON_ERROR_STOP=1 -f (Join-Path $ServerDir "schema\bootstrap.sql") $Database
if ($LASTEXITCODE -ne 0) { throw "bootstrap.sql failed" }

Write-Host "==> server token, and pointing the plugin at http://127.0.0.1:$Port"
& $VenvPython (Join-Path $ServerDir "scripts\configure_plugin.py") --api-url "http://127.0.0.1:$Port"
if ($LASTEXITCODE -ne 0) { throw "configure_plugin.py failed" }

Write-Host "==> embedding runtime (semantic recall)"
if ($SkipEmbeddings) {
  Write-Host "skipped (-SkipEmbeddings); recall will not inject context until it is installed"
} else {
  & $VenvPython (Join-Path $ServerDir "scripts\install_embed_deps.py")
  if ($LASTEXITCODE -ne 0) { throw "install_embed_deps.py failed (needs Node.js and npm on PATH)" }
}

Write-Host "==> scheduled task '$TaskName' on port $Port"
$Dsn = "dbname=$Database user=$Role host=$PgHost port=$PgPort"
$RunServer = Join-Path $ServerDir "windows\run_server.py"
$Arguments = "`"$RunServer`" --dsn `"$Dsn`" --port $Port --log `"$Log`""
$Action = New-ScheduledTaskAction -Execute $VenvPythonw -Argument $Arguments -WorkingDirectory $ServerDir
$Trigger = New-ScheduledTaskTrigger -AtLogOn -User "$env:USERDOMAIN\$env:USERNAME"
$Settings = New-ScheduledTaskSettingsSet -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries `
  -ExecutionTimeLimit ([TimeSpan]::Zero) -RestartCount 999 -RestartInterval (New-TimeSpan -Minutes 1)
$Principal = New-ScheduledTaskPrincipal -UserId "$env:USERDOMAIN\$env:USERNAME" -LogonType Interactive -RunLevel Limited
if ($NoScheduledTask) {
  Write-Host "(-NoScheduledTask: starting the server for this session only)"
  Start-Process -FilePath $VenvPythonw -ArgumentList $Arguments -WorkingDirectory $ServerDir | Out-Null
} else {
  Register-ScheduledTask -TaskName $TaskName -Action $Action -Trigger $Trigger -Settings $Settings `
    -Principal $Principal -Force | Out-Null
  Stop-ScheduledTask -TaskName $TaskName -ErrorAction SilentlyContinue
  Start-ScheduledTask -TaskName $TaskName
}

Write-Host "==> waiting for the server"
# No token is sent, so a 401 is the proof the server is up.
$Url = "http://127.0.0.1:$Port/workspaces/default/tables"
$Up = $false
for ($i = 0; $i -lt 50; $i++) {
  try {
    Invoke-WebRequest -Uri $Url -TimeoutSec 2 -UseBasicParsing | Out-Null
  } catch {
    $code = $null
    if ($_.Exception.Response) { $code = [int]$_.Exception.Response.StatusCode }
    if ($code -eq 401) { $Up = $true; break }
    Start-Sleep -Milliseconds 200
  }
}
if (-not $Up) { throw "server did not answer on port $Port; see $Log" }

Write-Host "Done. Start a new Claude Code session; memory lands in database '$Database'."
