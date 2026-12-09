#Requires -RunAsAdministrator
<#
.SYNOPSIS
    Turns on Windows' built-in OpenSSH server for key-based admin logins, and keeps it on across restarts.

.DESCRIPTION
    Safe to run again: each step checks what is already in place.
      1. Installs the OpenSSH Server Windows capability if it is missing.
      2. Sets the sshd service to start automatically at boot, and to restart itself if it ever crashes.
      3. Opens TCP 22 in Windows Firewall, but only from the addresses in -AllowFrom.
      4. Adds the given public key(s) to administrators_authorized_keys (the file sshd uses for members
         of the Administrators group) and locks that file down to Administrators and SYSTEM, which
         sshd insists on.
      5. Makes PowerShell (7 if installed, otherwise Windows PowerShell) the shell for SSH sessions.
      6. Turns off SSH password logins unless -AllowPasswordLogin is given, so only keys get in.

.EXAMPLE
    .\Enable-OpenSshServer.ps1 -AuthorizedKey 'ssh-ed25519 AAAA... me@laptop'
#>
[CmdletBinding()]
param(
    [Parameter(Mandatory)]
    [string[]]$AuthorizedKey,

    # Who may connect on port 22. LocalSubnet is the host's own subnet; add other subnets as CIDR.
    [string[]]$AllowFrom = @('LocalSubnet', '192.168.20.0/24'),

    [switch]$AllowPasswordLogin
)

Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'
$utf8 = New-Object System.Text.UTF8Encoding($false)   # sshd can't read files with a BOM
function Write-Step([string]$Message) { Write-Host "==> $Message" -ForegroundColor Cyan }

foreach ($key in $AuthorizedKey) {
    if ($key -notmatch '^(ssh-(ed25519|rsa)|ecdsa-sha2-\S+|sk-\S+)\s+\S+') { throw "Not an SSH public key: $key" }
}

Write-Step 'OpenSSH Server feature'
if (Get-Service sshd -ErrorAction SilentlyContinue) {
    Write-Host '    already installed'
} else {
    # dism.exe rather than Get/Add-WindowsCapability: those cmdlets fail with "Class not registered"
    # under PowerShell 7, and dism.exe works from any shell.
    Write-Host '    installing OpenSSH.Server (can take a few minutes)'
    dism.exe /Online /Add-Capability /CapabilityName:OpenSSH.Server~~~~0.0.1.0 /NoRestart /Quiet
    if ($LASTEXITCODE -notin 0, 3010) { throw "dism.exe failed to add OpenSSH.Server (exit code $LASTEXITCODE)." }
    if (-not (Get-Service sshd -ErrorAction SilentlyContinue)) {
        throw 'OpenSSH.Server was added but the sshd service is missing. A restart may be needed; then run this script again.'
    }
}

Write-Step 'sshd service: automatic start, restart on failure'
Set-Service -Name sshd -StartupType Automatic
# Restart 1 minute after each failure; forget failures after a day.
sc.exe failure sshd reset= 86400 actions= restart/60000/restart/60000/restart/60000 | Out-Null
Start-Service sshd   # the first start also creates sshd_config and the host keys

Write-Step "Firewall: TCP 22 from $($AllowFrom -join ', ')"
$rule = Get-NetFirewallRule -Name 'OpenSSH-Server-In-TCP' -ErrorAction SilentlyContinue
if (-not $rule) {
    $rule = New-NetFirewallRule -Name 'OpenSSH-Server-In-TCP' -DisplayName 'OpenSSH SSH Server (sshd)' `
        -Direction Inbound -Protocol TCP -LocalPort 22 -Action Allow
}
$rule | Set-NetFirewallRule -Enabled True -Profile Any -RemoteAddress $AllowFrom

Write-Step 'Authorized keys for administrators'
$keysFile = Join-Path $env:ProgramData 'ssh\administrators_authorized_keys'
$existing = if (Test-Path $keysFile) { @(Get-Content $keysFile | ForEach-Object { $_.Trim() }) } else { @() }
$added = 0
foreach ($key in $AuthorizedKey) {
    if ($existing -notcontains $key.Trim()) { $existing += $key.Trim(); $added++ }
}
[System.IO.File]::WriteAllText($keysFile, (($existing | Where-Object { $_ }) -join "`n") + "`n", $utf8)
# Administrators (S-1-5-32-544) and SYSTEM (S-1-5-18) only; sshd ignores the file otherwise.
icacls.exe $keysFile /inheritance:r /grant '*S-1-5-32-544:F' /grant '*S-1-5-18:F' | Out-Null
Write-Host "    $added key(s) added, $(@($existing | Where-Object { $_ }).Count) in the file"

Write-Step 'Default shell for SSH sessions'
$pwsh = Join-Path $env:ProgramFiles 'PowerShell\7\pwsh.exe'
$shell = if (Test-Path $pwsh) { $pwsh } else { Join-Path $env:SystemRoot 'System32\WindowsPowerShell\v1.0\powershell.exe' }
# Set just the one value. (New-Item -Force on the existing key tries to replace the whole key,
# which its permissions don't allow.) reg.exe creates the key if it's missing.
reg.exe add 'HKLM\SOFTWARE\OpenSSH' /v DefaultShell /t REG_SZ /d $shell /f | Out-Null
if ($LASTEXITCODE -ne 0) { throw "Couldn't set the SSH default shell (reg.exe exit code $LASTEXITCODE)." }
Write-Host "    $shell"

Write-Step "SSH password logins: $(if ($AllowPasswordLogin) { 'allowed' } else { 'off (keys only)' })"
$configFile = Join-Path $env:ProgramData 'ssh\sshd_config'
$value = if ($AllowPasswordLogin) { 'yes' } else { 'no' }
$lines = [System.Collections.Generic.List[string]]@(Get-Content $configFile)
# On Windows, keyboard-interactive is just another way of asking for the account password, so it
# has to follow PasswordAuthentication.
foreach ($option in 'PasswordAuthentication', 'KbdInteractiveAuthentication') {
    $index = -1
    for ($i = 0; $i -lt $lines.Count; $i++) {
        if ($lines[$i] -match '^\s*Match\s') { break }                 # settings must sit above any Match block
        if ($lines[$i] -match "^\s*#?\s*$option\s") { $index = $i; break }
    }
    if ($index -ge 0) { $lines[$index] = "$option $value" } else { $lines.Insert(0, "$option $value") }
}
[System.IO.File]::WriteAllText($configFile, ($lines -join "`r`n") + "`r`n", $utf8)
Restart-Service sshd

Write-Step 'Result'
$service = Get-Service sshd
$listening = [bool](Get-NetTCPConnection -LocalPort 22 -State Listen -ErrorAction SilentlyContinue)
Write-Host "    service: $($service.Status), start type $($service.StartType); listening on 22: $listening"
Write-Host "    log in as: $(whoami)   (from another machine: ssh $($env:USERNAME.ToLower())@$($env:COMPUTERNAME.ToLower()))"
