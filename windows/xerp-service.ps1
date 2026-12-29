# x.erp Windows background service & local recovery helper.
# Called by the installer / uninstaller:
#   xerp-service.ps1 -Action install               -AppDir <dir> -DataDir <dir> -Port 8686
#   xerp-service.ps1 -Action uninstall             -AppDir <dir>
#   xerp-service.ps1 -Action stop                  -AppDir <dir>
#   xerp-service.ps1 -Action inspect-data          -AppDir <dir> -DataDir <dir> -OutFile <file>
#   xerp-service.ps1 -Action prepare-secret-dir    -DataDir <dir> -OutFile <file>
#   xerp-service.ps1 -Action recover-admin         -AppDir <dir> -DataDir <dir> -Username <user> -SecretFile <file> -ResultFile <file>
#   xerp-service.ps1 -Action recover-rollback      -AppDir <dir> -DataDir <dir> -ResultFile <file>
#   xerp-service.ps1 -Action cleanup-secret        -SecretPath <path>
#   xerp-service.ps1 -Action prepare-init-password -DataDir <dir>
#   xerp-service.ps1 -Action protect-init-password -DataDir <dir>
# Keep this file ASCII-only: Windows PowerShell 5.1 reads BOM-less files as ANSI.
param(
  [Parameter(Mandatory = $true)][ValidateSet('install', 'uninstall', 'stop', 'inspect-data', 'prepare-secret-dir', 'recover-admin', 'recover-rollback', 'cleanup-secret', 'prepare-init-password', 'protect-init-password')][string]$Action,
  [string]$AppDir = '',
  [string]$DataDir = (Join-Path $env:ProgramData 'XERP'),
  [int]$Port = 8686,
  [string]$Username = 'admin',
  [string]$SecretFile = '',
  [string]$SecretPath = '',
  [string]$OutFile = '',
  [string]$ResultFile = ''
)
$ErrorActionPreference = 'Stop'
$TaskName = 'x.erp'
$RuleName = 'xerp-tcp-in'
if ($AppDir) { $AppDir = $AppDir.TrimEnd('\') }
$Utf8Bom = New-Object Text.UTF8Encoding $true
$Utf8NoBom = New-Object Text.UTF8Encoding $false
$LogFile = Join-Path $DataDir 'install.log'
function Log($m) { try { Add-Content -Path $LogFile -Value ((Get-Date -Format 'yyyy-MM-dd HH:mm:ss') + '  ' + $m) } catch {} }

function Test-IsLocalAdmin {
  try {
    $id = [Security.Principal.WindowsIdentity]::GetCurrent()
    if ($id.User -and $id.User.Value -eq 'S-1-5-18') { return $true }
    $principal = New-Object Security.Principal.WindowsPrincipal($id)
    return $principal.IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)
  } catch {
    return $false
  }
}

function Get-RunningXerpNodePids([string]$TargetAppDir) {
  if (-not $TargetAppDir) { return @() }
  $norm = $TargetAppDir.TrimEnd('\')
  try {
    $procs = Get-CimInstance Win32_Process -Filter "Name='node.exe'" -ErrorAction SilentlyContinue |
      Where-Object { $_.ExecutablePath -and $_.ExecutablePath.StartsWith($norm, [StringComparison]::OrdinalIgnoreCase) }
    if (-not $procs) { return @() }
    return @($procs | ForEach-Object { [int]$_.ProcessId })
  } catch {
    return @()
  }
}

function Stop-Xerp {
  try { Stop-ScheduledTask -TaskName $TaskName -ErrorAction Stop } catch {}
  # Only kill node.exe processes that belong to this installation
  Get-RunningXerpNodePids $AppDir | ForEach-Object {
    try { Stop-Process -Id $_ -Force -ErrorAction Stop } catch {}
  }
  Start-Sleep -Milliseconds 800
}

function Overwrite-AndRemoveFile([string]$FilePath) {
  if (-not $FilePath -or -not (Test-Path -LiteralPath $FilePath -PathType Leaf)) { return $true }
  try {
    $len = (Get-Item -LiteralPath $FilePath -Force).Length
    if ($len -gt 0) {
      $fs = [IO.File]::Open($FilePath, [IO.FileMode]::Open, [IO.FileAccess]::Write, [IO.FileShare]::None)
      try {
        $zeros = New-Object byte[] ([Math]::Min([int64]65536, $len))
        $rem = [int64]$len
        while ($rem -gt 0) {
          $chunk = [int][Math]::Min([int64]$zeros.Length, $rem)
          $fs.Write($zeros, 0, $chunk)
          $rem -= $chunk
        }
        $fs.Flush($true)
      } finally {
        $fs.Dispose()
      }
    }
  } catch {}
  try { Remove-Item -LiteralPath $FilePath -Force -ErrorAction SilentlyContinue } catch {}
  return (-not (Test-Path -LiteralPath $FilePath))
}

function Remove-SecretSecurely([string]$TargetPath) {
  if (-not $TargetPath) { return $true }
  $allOk = $true
  $dirToClean = ''
  if (Test-Path -LiteralPath $TargetPath -PathType Leaf) {
    $parent = Split-Path -Parent $TargetPath
    if (-not (Overwrite-AndRemoveFile $TargetPath)) { $allOk = $false }
    if ($parent -and (Split-Path -Leaf $parent) -like '.recovery-tmp-*') {
      $dirToClean = $parent
    }
  } elseif (Test-Path -LiteralPath $TargetPath -PathType Container) {
    $leaf = Split-Path -Leaf $TargetPath
    if ($leaf -like '.recovery-tmp-*') { $dirToClean = $TargetPath }
  }
  if ($dirToClean -and (Test-Path -LiteralPath $dirToClean -PathType Container)) {
    Get-ChildItem -LiteralPath $dirToClean -Recurse -File -Force -ErrorAction SilentlyContinue | ForEach-Object {
      if (-not (Overwrite-AndRemoveFile $_.FullName)) { $allOk = $false }
    }
    try { Remove-Item -LiteralPath $dirToClean -Recurse -Force -ErrorAction SilentlyContinue } catch {}
    if (Test-Path -LiteralPath $dirToClean) { $allOk = $false }
  }
  return $allOk
}

function Write-ResultText([string]$PathToWrite, [string]$Text) {
  if (-not $PathToWrite) { return }
  [IO.File]::WriteAllText($PathToWrite, $Text, $Utf8Bom)
}

function Test-PathAdminSystemAcl([string]$TargetPath, [bool]$IsDirectory = $false) {
  try {
    $allowedSids = @('S-1-5-32-544', 'S-1-5-18')
    $checkOne = {
      param([string]$OnePath, [bool]$ExpectDir, [bool]$IsRoot)
      $item = Get-Item -LiteralPath $OnePath -Force -ErrorAction Stop
      if (($item.Attributes -band [IO.FileAttributes]::ReparsePoint) -ne 0) { return $false }
      $acl = Get-Acl -LiteralPath $OnePath -ErrorAction Stop
      if ($IsRoot -and (-not $acl.AreAccessRulesProtected)) { return $false }
      $ownerSid = $acl.GetOwner([Security.Principal.SecurityIdentifier]).Value
      if ($allowedSids -notcontains $ownerSid) { return $false }
      $seenFull = @{}
      foreach ($rule in $acl.Access) {
        if ($IsRoot -and $rule.IsInherited) { return $false }
        if ($rule.AccessControlType -eq 'Deny') { return $false }
        $sid = $rule.IdentityReference.Translate([Security.Principal.SecurityIdentifier]).Value
        if ($allowedSids -notcontains $sid) { return $false }
        $isFull = ($rule.AccessControlType -eq 'Allow' -and (($rule.FileSystemRights -band [Security.AccessControl.FileSystemRights]::FullControl) -eq [Security.AccessControl.FileSystemRights]::FullControl))
        if ($ExpectDir) {
          $ci = ($rule.InheritanceFlags -band [Security.AccessControl.InheritanceFlags]::ContainerInherit) -ne 0
          $oi = ($rule.InheritanceFlags -band [Security.AccessControl.InheritanceFlags]::ObjectInherit) -ne 0
          $propNone = ($rule.PropagationFlags -eq [Security.AccessControl.PropagationFlags]::None)
          if ($isFull -and $ci -and $oi -and $propNone) { $seenFull[$sid] = $true }
        } else {
          if ($isFull) { $seenFull[$sid] = $true }
        }
      }
      return ($seenFull.ContainsKey('S-1-5-32-544') -and $seenFull.ContainsKey('S-1-5-18'))
    }
    if (-not (& $checkOne $TargetPath $IsDirectory $true)) { return $false }
    if ($IsDirectory) {
      $children = Get-ChildItem -LiteralPath $TargetPath -Recurse -Force -ErrorAction Stop
      foreach ($child in $children) {
        if (-not (& $checkOne $child.FullName $child.PSIsContainer $false)) { return $false }
      }
    }
    return $true
  } catch {
    return $false
  }
}

function Protect-PathAdminSystem([string]$TargetPath, [bool]$IsDirectory) {
  if ($IsDirectory) {
    & icacls.exe $TargetPath /setowner '*S-1-5-32-544' /T /L | Out-Null
    if ($LASTEXITCODE -ne 0) { return $false }
    & icacls.exe $TargetPath /inheritance:r /grant:r '*S-1-5-32-544:(OI)(CI)F' '*S-1-5-18:(OI)(CI)F' | Out-Null
  } else {
    & icacls.exe $TargetPath /setowner '*S-1-5-32-544' /L | Out-Null
    if ($LASTEXITCODE -ne 0) { return $false }
    & icacls.exe $TargetPath /inheritance:r /grant:r '*S-1-5-32-544:F' '*S-1-5-18:F' | Out-Null
  }
  if ($LASTEXITCODE -ne 0) { return $false }
  return (Test-PathAdminSystemAcl $TargetPath $IsDirectory)
}

New-Item -ItemType Directory -Force -Path $DataDir | Out-Null

if ($Action -eq 'cleanup-secret') {
  if (-not (Remove-SecretSecurely $SecretPath)) {
    Log 'cleanup-secret failed: secret target still exists'
    exit 1
  }
  exit 0
}

if ($Action -eq 'prepare-init-password') {
  if (-not (Test-IsLocalAdmin)) {
    Log 'prepare-init-password denied: not local admin'
    exit 5
  }
  $initPwd = Join-Path $DataDir 'admin-password.txt'
  try {
    if (-not (Test-Path -LiteralPath $initPwd -PathType Leaf)) {
      [IO.File]::WriteAllBytes($initPwd, [byte[]]@())
    }
    if (-not (Protect-PathAdminSystem $initPwd $false)) {
      Remove-SecretSecurely $initPwd
      Log 'prepare-init-password failed: icacls returned non-zero'
      exit 1
    }
    Log 'init password file created with restricted ACL before secret write'
    exit 0
  } catch {
    Remove-SecretSecurely $initPwd
    Log 'prepare-init-password failed with exception'
    exit 1
  }
}

if ($Action -eq 'protect-init-password') {
  if (-not (Test-IsLocalAdmin)) {
    Log 'protect-init-password denied: not local admin'
    exit 5
  }
  $initPwd = Join-Path $DataDir 'admin-password.txt'
  if (-not (Test-Path -LiteralPath $initPwd -PathType Leaf)) {
    Log 'protect-init-password failed: file missing'
    exit 1
  }
  if (-not (Protect-PathAdminSystem $initPwd $false)) {
    Remove-SecretSecurely $initPwd
    Log 'protect-init-password failed: ACL restrict or post-write verification failed'
    exit 1
  }
  Log 'init password file ACL restricted to Administrators and SYSTEM'
  exit 0
}

if ($Action -eq 'inspect-data') {
  if (-not $AppDir) { throw 'AppDir is required for inspect-data' }
  $node = Join-Path $AppDir 'node.exe'
  $script = Join-Path $AppDir 'win-admin-recovery.js'
  if (-not (Test-Path -LiteralPath $node) -or -not (Test-Path -LiteralPath $script)) {
    Write-ResultText $OutFile "OK=0`nERROR=recovery runtime missing`n"
    exit 1
  }
  $psi = New-Object Diagnostics.ProcessStartInfo
  $psi.FileName = $node
  $psi.Arguments = '"' + $script + '" inspect --data "' + $DataDir + '" --format kv'
  $psi.UseShellExecute = $false
  $psi.CreateNoWindow = $true
  $psi.RedirectStandardOutput = $true
  $psi.RedirectStandardError = $true
  $psi.StandardOutputEncoding = $Utf8NoBom
  $psi.StandardErrorEncoding = $Utf8NoBom
  $proc = [Diagnostics.Process]::Start($psi)
  $stdout = $proc.StandardOutput.ReadToEnd()
  $stderr = $proc.StandardError.ReadToEnd()
  $proc.WaitForExit()
  if (-not $stdout -and $stderr) {
    $stdout = "OK=0`nERROR=" + ($stderr -replace '[\r\n]+', ' ') + "`n"
  }
  Write-ResultText $OutFile $stdout
  exit $proc.ExitCode
}

if ($Action -eq 'prepare-secret-dir') {
  if (-not (Test-IsLocalAdmin)) {
    Log 'prepare-secret-dir denied: not local admin'
    exit 5
  }
  $dir = Join-Path $DataDir ('.recovery-tmp-' + [Guid]::NewGuid().ToString('N'))
  New-Item -ItemType Directory -Force -Path $dir | Out-Null
  if (-not (Protect-PathAdminSystem $dir $true)) {
    Remove-SecretSecurely $dir
    Log 'prepare-secret-dir failed: unable to lock directory ACL'
    exit 1
  }
  Write-ResultText $OutFile $dir
  exit 0
}

if ($Action -eq 'recover-admin') {
  $pwdBytes = $null
  $pwdText = ''
  try {
    if (-not (Test-IsLocalAdmin)) {
      Log 'recover-admin denied: not local admin'
      Write-ResultText $ResultFile "OK=0`nCODE=NOT_LOCAL_ADMIN`nROLLED_BACK=0`nCLEANUP_OK=1`nSTARTUP_BLOCKED=1`nERROR=local Windows administrator privilege required`n"
      exit 5
    }
    if (-not $AppDir) { throw 'AppDir is required for recover-admin' }
    if (-not $Username -or $Username -match '["\r\n]' -or $Username.Length -gt 64) {
      Log 'recover-admin rejected: invalid username format'
      Write-ResultText $ResultFile "OK=0`nCODE=INVALID_USERNAME`nROLLED_BACK=0`nCLEANUP_OK=1`nSTARTUP_BLOCKED=1`nERROR=invalid target username`n"
      exit 1
    }
    if (-not $SecretFile -or -not (Test-Path -LiteralPath $SecretFile -PathType Leaf)) {
      Log 'recover-admin failed: secret file missing'
      Write-ResultText $ResultFile "OK=0`nCODE=SECRET_MISSING`nROLLED_BACK=0`nCLEANUP_OK=0`nSTARTUP_BLOCKED=1`nERROR=secret input file missing`n"
      exit 1
    }
    # P2-W7: Post-write final ACL and directory inheritance verification BEFORE reading secret file
    $secretParentDir = Split-Path -Parent $SecretFile
    if (-not (Test-PathAdminSystemAcl $secretParentDir $true)) {
      $rmOk = Remove-SecretSecurely $SecretFile
      if (-not (Remove-SecretSecurely $secretParentDir)) { $rmOk = $false }
      Log 'recover-admin aborted: post-write secret directory/file ACL verification failed'
      Write-ResultText $ResultFile ("OK=0`nCODE=ACL_VERIFY_FAILED`nROLLED_BACK=0`nCLEANUP_OK=" + $(if ($rmOk) {'1'} else {'0'}) + "`nSTARTUP_BLOCKED=1`nERROR=post-write ACL verification failed for secret input directory/file`n")
      exit 1
    }
    # Read secret into memory and immediately overwrite + delete + verify removal BEFORE spawning node
    $pwdText = [IO.File]::ReadAllText($SecretFile, $Utf8NoBom)
    $origSecretFile = $SecretFile
    if (-not (Remove-SecretSecurely $origSecretFile)) {
      Log 'recover-admin aborted: failed to delete temporary secret file before spawn'
      Write-ResultText $ResultFile "OK=0`nCODE=CLEANUP_FAILED`nROLLED_BACK=0`nCLEANUP_OK=0`nSTARTUP_BLOCKED=1`nERROR=failed to remove temporary secret file before recovery`n"
      exit 1
    }
    $SecretFile = ''

    # Ensure no running x.erp server holds locks on databases
    Stop-Xerp
    $left = Get-RunningXerpNodePids $AppDir
    if ($left.Count -gt 0) {
      Log 'recover-admin aborted: x.erp node process still running'
      Write-ResultText $ResultFile "OK=0`nCODE=SERVICE_RUNNING`nROLLED_BACK=0`nCLEANUP_OK=1`nSTARTUP_BLOCKED=1`nERROR=x.erp service is still running`n"
      exit 1
    }

    $node = Join-Path $AppDir 'node.exe'
    $script = Join-Path $AppDir 'win-admin-recovery.js'
    if (-not (Test-Path -LiteralPath $node) -or -not (Test-Path -LiteralPath $script)) {
      Log 'recover-admin failed: recovery script missing'
      Write-ResultText $ResultFile "OK=0`nCODE=RUNTIME_MISSING`nROLLED_BACK=0`nCLEANUP_OK=1`nSTARTUP_BLOCKED=1`nERROR=recovery runtime missing`n"
      exit 1
    }

    $actor = ''
    if ($env:USERDOMAIN) { $actor = $env:USERDOMAIN + '\' + $env:USERNAME } else { $actor = $env:USERNAME }
    $psi = New-Object Diagnostics.ProcessStartInfo
    $psi.FileName = $node
    # Password is sent ONLY via stdin pipe, never via command-line arguments
    $psi.Arguments = '"' + $script + '" apply --data "' + $DataDir + '" --username "' + $Username + '" --confirm-local-admin --password-stdin --actor "' + $actor + '" --app-dir "' + $AppDir + '" --format kv'
    $psi.UseShellExecute = $false
    $psi.CreateNoWindow = $true
    $psi.RedirectStandardInput = $true
    $psi.RedirectStandardOutput = $true
    $psi.RedirectStandardError = $true
    $psi.StandardOutputEncoding = $Utf8NoBom
    $psi.StandardErrorEncoding = $Utf8NoBom

    $proc = [Diagnostics.Process]::Start($psi)
    $pwdBytes = $Utf8NoBom.GetBytes($pwdText)
    $pwdText = ''
    $proc.StandardInput.BaseStream.Write($pwdBytes, 0, $pwdBytes.Length)
    $proc.StandardInput.BaseStream.Flush()
    $proc.StandardInput.Close()
    [Array]::Clear($pwdBytes, 0, $pwdBytes.Length)
    $pwdBytes = $null

    $stdout = $proc.StandardOutput.ReadToEnd()
    $stderr = $proc.StandardError.ReadToEnd()
    $proc.WaitForExit()
    if (-not $stdout -and $stderr) {
      $stdout = "OK=0`nCODE=RECOVERY_FAILED`nROLLED_BACK=0`nCLEANUP_OK=0`nSTARTUP_BLOCKED=1`nERROR=" + ($stderr -replace '[\r\n]+', ' ') + "`n"
    }
    $cleanupOk = $true
    if ($origSecretFile -and -not (Remove-SecretSecurely $origSecretFile)) { $cleanupOk = $false }
    try {
      $tmpDirsAfter = @(Get-ChildItem -LiteralPath $DataDir -Directory -Force -Filter '.recovery-tmp-*' -ErrorAction Stop)
      foreach ($tdItem in $tmpDirsAfter) {
        if (-not (Remove-SecretSecurely $tdItem.FullName)) { $cleanupOk = $false }
      }
    } catch {
      Log ('recover-admin cleanup scan failed: ' + $_.Exception.Message)
      $cleanupOk = $false
    }
    if (-not $cleanupOk) {
      Log 'admin password recovery cleanup failed: temporary secret remains on disk or scan failed'
      Write-ResultText $ResultFile "OK=0`nCODE=CLEANUP_FAILED`nROLLED_BACK=0`nCLEANUP_OK=0`nSTARTUP_BLOCKED=1`nERROR=temporary secret file or directory cleanup/scan failed`n"
      exit 1
    }
    Write-ResultText $ResultFile $stdout
    if ($proc.ExitCode -eq 0) {
      Log ('admin password recovery succeeded for user ' + $Username)
    } else {
      Log ('admin password recovery failed for user ' + $Username + ' (exit ' + $proc.ExitCode + ')')
    }
    exit $proc.ExitCode
  } catch {
    $cleanupOk = $true
    if ($SecretFile -and -not (Remove-SecretSecurely $SecretFile)) { $cleanupOk = $false }
    if ($origSecretFile -and -not (Remove-SecretSecurely $origSecretFile)) { $cleanupOk = $false }
    Log ('recover-admin exception: ' + $_.Exception.Message)
    Write-ResultText $ResultFile ("OK=0`nCODE=RECOVERY_EXCEPTION`nROLLED_BACK=0`nCLEANUP_OK=" + $(if ($cleanupOk) {'1'} else {'0'}) + "`nSTARTUP_BLOCKED=1`nERROR=" + ($_.Exception.Message -replace '[\r\n]+', ' ') + "`n")
    exit 1
  } finally {
    $pwdText = ''
    if ($pwdBytes -ne $null) {
      [Array]::Clear($pwdBytes, 0, $pwdBytes.Length)
      $pwdBytes = $null
    }
    if ($SecretFile -and -not (Remove-SecretSecurely $SecretFile)) {
      Write-ResultText $ResultFile "OK=0`nCODE=CLEANUP_FAILED`nROLLED_BACK=0`nCLEANUP_OK=0`nSTARTUP_BLOCKED=1`nERROR=temporary secret cleanup failed in finally`n"
    }
  }
}

if ($Action -eq 'recover-rollback') {
  if (-not (Test-IsLocalAdmin)) {
    Log 'recover-rollback denied: not local admin'
    Write-ResultText $ResultFile "OK=0`nCODE=NOT_LOCAL_ADMIN`nROLLED_BACK=0`nCLEANUP_OK=1`nSTARTUP_BLOCKED=1`nERROR=local Windows administrator privilege required`n"
    exit 5
  }
  if (-not $AppDir) { throw 'AppDir is required for recover-rollback' }
  Stop-Xerp
  $left = Get-RunningXerpNodePids $AppDir
  if ($left.Count -gt 0) {
    Log 'recover-rollback aborted: x.erp node process still running'
    Write-ResultText $ResultFile "OK=0`nCODE=SERVICE_RUNNING`nROLLED_BACK=0`nCLEANUP_OK=1`nSTARTUP_BLOCKED=1`nERROR=x.erp service is still running`n"
    exit 1
  }
  $node = Join-Path $AppDir 'node.exe'
  $script = Join-Path $AppDir 'win-admin-recovery.js'
  if (-not (Test-Path -LiteralPath $node) -or -not (Test-Path -LiteralPath $script)) {
    Log 'recover-rollback failed: recovery script missing'
    Write-ResultText $ResultFile "OK=0`nCODE=RUNTIME_MISSING`nROLLED_BACK=0`nCLEANUP_OK=1`nSTARTUP_BLOCKED=1`nERROR=recovery runtime missing`n"
    exit 1
  }
  $psi = New-Object Diagnostics.ProcessStartInfo
  $psi.FileName = $node
  $psi.Arguments = '"' + $script + '" rollback --data "' + $DataDir + '" --format kv'
  $psi.UseShellExecute = $false
  $psi.CreateNoWindow = $true
  $psi.RedirectStandardOutput = $true
  $psi.RedirectStandardError = $true
  $psi.StandardOutputEncoding = $Utf8NoBom
  $psi.StandardErrorEncoding = $Utf8NoBom
  $proc = [Diagnostics.Process]::Start($psi)
  $stdout = $proc.StandardOutput.ReadToEnd()
  $stderr = $proc.StandardError.ReadToEnd()
  $proc.WaitForExit()
  if (-not $stdout -and $stderr) {
    $stdout = "OK=0`nCODE=ROLLBACK_FAILED`nROLLED_BACK=0`nCLEANUP_OK=0`nSTARTUP_BLOCKED=1`nERROR=" + ($stderr -replace '[\r\n]+', ' ') + "`n"
  }
  $rbCleanupOk = $true
  try {
    $rbTmpDirs = @(Get-ChildItem -LiteralPath $DataDir -Directory -Force -Filter '.recovery-tmp-*' -ErrorAction Stop)
    foreach ($rbTd in $rbTmpDirs) {
      if (-not (Remove-SecretSecurely $rbTd.FullName)) { $rbCleanupOk = $false }
    }
  } catch {
    Log ('recover-rollback cleanup scan failed: ' + $_.Exception.Message)
    $rbCleanupOk = $false
  }
  if (-not $rbCleanupOk) {
    Write-ResultText $ResultFile "OK=0`nCODE=CLEANUP_FAILED`nROLLED_BACK=0`nCLEANUP_OK=0`nSTARTUP_BLOCKED=1`nERROR=temporary secret directory cleanup or scan failed during rollback`n"
    exit 1
  }
  Write-ResultText $ResultFile $stdout
  if ($proc.ExitCode -eq 0) {
    Log 'admin recovery rollback succeeded'
  } else {
    Log ('admin recovery rollback failed (exit ' + $proc.ExitCode + ')')
  }
  exit $proc.ExitCode
}

if (-not $AppDir) { throw 'AppDir is required' }

if ($Action -eq 'stop') { Stop-Xerp; Log 'stopped'; exit 0 }

if ($Action -eq 'uninstall') {
  Stop-Xerp
  try { Unregister-ScheduledTask -TaskName $TaskName -Confirm:$false -ErrorAction Stop } catch {}
  try { Remove-NetFirewallRule -Name $RuleName -ErrorAction Stop } catch {}
  Log 'uninstalled (data kept)'
  exit 0
}

# ---- install / upgrade ----
Stop-Xerp
# P1-W6: Refuse to start service while recovery/migration state or temporary secret dirs remain (fail-closed on scan error)
$recoveryState = Join-Path $DataDir '.admin-recovery-state.json'
$migrationState = Join-Path $DataDir '.deployment-migration-state.json'
try {
  $leftoverTmpDirs = @(Get-ChildItem -LiteralPath $DataDir -Directory -Force -Filter '.recovery-tmp-*' -ErrorAction Stop)
} catch {
  Log ('install/start blocked: unable to scan .recovery-tmp-* directories: ' + $_.Exception.Message)
  exit 1
}
if ((Test-Path -LiteralPath $recoveryState) -or (Test-Path -LiteralPath $migrationState) -or ($leftoverTmpDirs.Count -gt 0)) {
  Log 'install/start blocked: pending recovery/migration state (.admin-recovery-state.json / .deployment-migration-state.json) or leftover .recovery-tmp-* directory detected'
  exit 1
}
$node = Join-Path $AppDir 'node.exe'
$pwdFile = Join-Path $DataDir 'admin-password.txt'
$argLine = '"' + (Join-Path $AppDir 'portal.js') + '" --data "' + $DataDir + '" --port ' + $Port + ' --admin-password-file "' + $pwdFile + '"'

$act = New-ScheduledTaskAction -Execute $node -Argument $argLine -WorkingDirectory $AppDir
$trg = New-ScheduledTaskTrigger -AtStartup
$pri = New-ScheduledTaskPrincipal -UserId 'SYSTEM' -LogonType ServiceAccount -RunLevel Highest
# No time limit (scheduled tasks stop after 72h by default), restart if it crashes
$set = New-ScheduledTaskSettingsSet -ExecutionTimeLimit ([TimeSpan]::Zero) -RestartCount 999 -RestartInterval (New-TimeSpan -Minutes 1) `
  -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -StartWhenAvailable -MultipleInstances IgnoreNew
Register-ScheduledTask -TaskName $TaskName -Action $act -Trigger $trg -Principal $pri -Settings $set `
  -Description "x.erp server (http://127.0.0.1:$Port)" -Force | Out-Null
Log "task registered, port $Port, data $DataDir"

# Allow other computers on the same LAN only
try { Remove-NetFirewallRule -Name $RuleName -ErrorAction Stop } catch {}
try {
  New-NetFirewallRule -Name $RuleName -DisplayName "x.erp (TCP $Port)" -Direction Inbound -Protocol TCP -LocalPort $Port `
    -RemoteAddress LocalSubnet -Action Allow -Profile Any | Out-Null
  Log 'firewall rule added (LocalSubnet)'
} catch { Log ('firewall rule failed: ' + $_.Exception.Message) }

Start-ScheduledTask -TaskName $TaskName
for ($i = 0; $i -lt 40; $i++) {
  Start-Sleep -Milliseconds 500
  try {
    $r = Invoke-WebRequest -UseBasicParsing -TimeoutSec 2 -Uri "http://127.0.0.1:$Port/api/ping"
    if ($r.Content -match 'XERP') { Log 'server is up'; exit 0 }
  } catch {}
}
Log "server did not answer on port $Port within 20s; see $DataDir\logs"
exit 1
