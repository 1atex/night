param([Parameter(Mandatory=$true)][string]$Launcher)
$ErrorActionPreference = "Stop"
$root = Join-Path $env:RUNNER_TEMP ("Night transaction " + [Guid]::NewGuid().ToString("N"))
New-Item -ItemType Directory $root | Out-Null
Copy-Item $Launcher (Join-Path $root "Night.exe")
Copy-Item "$Launcher.config" (Join-Path $root "Night.exe.config")
function Apply-Import {
  $process = Start-Process (Join-Path $root "Night.exe") -ArgumentList "--apply-import" -PassThru -Wait
  return $process.ExitCode
}
function Plan-Import {
  $id = [Guid]::NewGuid().ToString("N")
  $stage = "import-stage-$id"
  $backup = "profile-backup-$id"
  New-Item -ItemType Directory (Join-Path $root $stage) | Out-Null
  @{stage=$stage;backup=$backup} | ConvertTo-Json | Set-Content (Join-Path $root "night-import.json") -Encoding utf8
  return @{stage=$stage;backup=$backup}
}
try {
  $profile = Join-Path $root "profile"
  New-Item -ItemType Directory $profile | Out-Null
  "original" | Set-Content (Join-Path $profile "sentinel.txt")
  $plan = Plan-Import
  if ((Apply-Import) -eq 0) { throw "Incomplete stage was accepted" }
  if ((Get-Content (Join-Path $profile "sentinel.txt")) -ne "original") { throw "Incomplete import changed the profile" }
  $plan.stage | Set-Content (Join-Path $root "$($plan.stage)/night-import-ready.json") -Encoding utf8
  "imported" | Set-Content (Join-Path $root "$($plan.stage)/sentinel.txt")
  $lock = [IO.File]::Open((Join-Path $profile "parent.lock"),[IO.FileMode]::OpenOrCreate,[IO.FileAccess]::ReadWrite,[IO.FileShare]::None)
  try { Apply-Import | Out-Null } finally { $lock.Dispose() }
  if ((Get-Content (Join-Path $profile "sentinel.txt")) -ne "original") { throw "Locked Night profile changed" }
  if ((Apply-Import) -ne 0) { throw "Ready import failed" }
  if ((Get-Content (Join-Path $profile "sentinel.txt")) -ne "imported") { throw "Imported profile not activated" }
  if ((Get-Content (Join-Path $root "$($plan.backup)/sentinel.txt")) -ne "original") { throw "Original Night backup lost" }
  $next = Plan-Import
  $next.stage | Set-Content (Join-Path $root "$($next.stage)/night-import-ready.json") -Encoding utf8
  "recovered" | Set-Content (Join-Path $root "$($next.stage)/sentinel.txt")
  Move-Item $profile (Join-Path $root $next.backup)
  if ((Apply-Import) -ne 0 -or (Get-Content (Join-Path $profile "sentinel.txt")) -ne "recovered") { throw "Interrupted directory swap did not recover" }
  @{stage=$next.stage;backup=$next.backup} | ConvertTo-Json | Set-Content (Join-Path $root "night-import.json") -Encoding utf8
  if ((Apply-Import) -ne 0 -or (Test-Path (Join-Path $root "night-import.json"))) { throw "Completed swap journal did not recover" }
  Write-Output "PASS: incomplete import rejected, live profile protected, backup retained, interrupted and completed swaps recover"

  $route = Join-Path $profile 'AlternateServices.bin'
  $workers = Join-Path $profile 'serviceworker.txt'
  $marker = Join-Path $profile 'night-import-network-v1.json'
  $report = Join-Path $profile 'night-import-report.json'
  $security = Join-Path $profile 'SiteSecurityServiceState.bin'
  $before = "https://old.example"
  $after = "https://new.example"
  $notify = "https://notify.example"
  $oldEntry = "`n$before/`n$before/sw.js`ntrue`ncache1`n0`n100`n100`n100`n0`ntrue`n1`nkey`nvalue`n1`n0`n-1`n0`n#`n"
  $newEntry = "`n$after/`n$after/sw.js`ntrue`ncache2`n0`n2000000000000000`n100`n100`n0`ntrue`n0`n1`n0`n-1`n0`n#`n"
  $pushEntry = "`n$notify/`n$notify/sw.js`nfalse`ncache3`n0`n100`n100`n100`n0`ntrue`n0`n1`n0`n-1`n0`n#`n"
  $registrations = "12`n$oldEntry$newEntry$pushEntry"
  [IO.File]::WriteAllText($route, 'before')
  [IO.File]::WriteAllText($security, 'keep')
  [IO.File]::WriteAllText($workers, $registrations)
  $metadata = @{source='Firefox';importedAt='2026-01-01T00:00:00.000Z'}
  $metadata | ConvertTo-Json | Set-Content $report
  if ((Apply-Import) -ne 0 -or !(Test-Path $route) -or (Test-Path $marker)) { throw 'Unrelated profile was migrated' }
  $metadata.source = 'Zen'
  $metadata | ConvertTo-Json | Set-Content $report
  $lock = [IO.File]::Open((Join-Path $profile "parent.lock"),[IO.FileMode]::OpenOrCreate,[IO.FileAccess]::ReadWrite,[IO.FileShare]::None)
  try { Apply-Import | Out-Null } finally { $lock.Dispose() }
  if (!(Test-Path $route) -or (Test-Path $marker) -or [IO.File]::ReadAllText($workers) -cne $registrations) { throw 'Live profile modified' }
  if ((Apply-Import) -ne 0 -or (Test-Path $route)) { throw 'Legacy route retained' }
  $result = Get-Content $marker -Raw | ConvertFrom-Json
  $backup = Join-Path $root $result.backup
  if ($result.removed -ne 1 -or [IO.File]::ReadAllText($workers) -cne "12`n$newEntry$pushEntry") { throw 'Wrong worker removed' }
  if ([IO.File]::ReadAllText((Join-Path $backup 'serviceworker.txt')) -cne $registrations -or
      [IO.File]::ReadAllText((Join-Path $backup 'AlternateServices.bin')) -ne 'before' -or
      [IO.File]::ReadAllText($security) -ne 'keep') { throw 'Missing backup or security data' }
  [IO.File]::WriteAllText($route, 'after')
  if ((Apply-Import) -ne 0 -or [IO.File]::ReadAllText($route) -ne 'after') { throw 'Network repair repeated' }
  Write-Output "PASS: one-time offline Zen repair, worker selection, backup, profile lock and security state"
} finally { Remove-Item $root -Recurse -Force -ErrorAction SilentlyContinue }
