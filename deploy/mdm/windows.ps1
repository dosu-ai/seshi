# Install seshi on a managed Windows machine and set it up for every user (docs/fleet.md).
# For Intune and Workspace ONE: runs as SYSTEM in 64-bit PowerShell, and is safe to run again.
$ErrorActionPreference = 'Stop'

$SeshiVersion = ''   # e.g. '0.43.0'; the latest release when empty
$OrgKey = ''         # only with [managed] org_key_file below
$InstallDir = Join-Path $env:ProgramFiles 'seshi'
$Work = Join-Path $env:TEMP ("seshi-mdm-" + [guid]::NewGuid())
New-Item -ItemType Directory -Path $Work | Out-Null

try {
  # The managed config every user's seshi reads (deploy/mdm/managed.example.toml explains each key).
  @'
server = "https://seshi.acme.internal"

[capture]
remotes = ["github.com/acme"]

[managed]
agents = ["claude-code", "codex", "cursor"]
service = true
# org_key_file = 'C:\ProgramData\seshi\org-key'
'@ | Set-Content -Path (Join-Path $Work 'managed.toml') -Encoding ascii

  # 1. The binary, checked against the release's SHA256SUMS, in Program Files.
  $installer = [scriptblock]::Create((Invoke-RestMethod 'https://github.com/dosu-ai/seshi/releases/latest/download/install.ps1'))
  if ($SeshiVersion) {
    & $installer -InstallDir $InstallDir -NoModifyPath -Version $SeshiVersion
  } else {
    & $installer -InstallDir $InstallDir -NoModifyPath
  }

  # On the machine's PATH, so every user's terminal finds seshi (hooks name it by its full path).
  $path = [Environment]::GetEnvironmentVariable('Path', 'Machine')
  if (($path -split ';') -notcontains $InstallDir) {
    [Environment]::SetEnvironmentVariable('Path', "$path;$InstallDir", 'Machine')
  }

  # 2. The managed config, the org key and the login task for every user.
  $seshi = Join-Path $InstallDir 'seshi.exe'
  $seshiArgs = @('managed', 'install', '--config', (Join-Path $Work 'managed.toml'))
  if ($OrgKey) {
    Set-Content -Path (Join-Path $Work 'org-key') -Value $OrgKey -Encoding ascii -NoNewline
    $seshiArgs += @('--org-key', (Join-Path $Work 'org-key'))
  }
  & $seshi @seshiArgs
  if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }
} finally {
  Remove-Item -Recurse -Force $Work
}
