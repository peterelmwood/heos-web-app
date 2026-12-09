#Requires -RunAsAdministrator
#Requires -Modules Hyper-V
<#
.SYNOPSIS
    Creates an Ubuntu Server VM on this Hyper-V host and installs it unattended.

.DESCRIPTION
    Downloads (and caches) the Ubuntu Server installer ISO, verifies its SHA-256, builds a small
    "cidata" seed ISO holding an Ubuntu autoinstall config, creates a Generation 2 VM with both
    ISOs attached, and boots it.

    The installer pauses once with "Continue with autoinstall? (yes|no)" in the VM window. That
    prompt is Ubuntu's guard against wiping the wrong machine; type yes and press Enter. The rest is
    unattended: the VM powers off when the install finishes, the script detaches both ISOs, deletes
    the seed ISO, boots the VM from its disk and waits for SSH.

    The resulting VM:
      - has one user (-Username) who logs in with the SSH key(s) you pass; password login over SSH
        is disabled
      - lets that user run sudo without a password, so it can be configured remotely by key alone
      - has the OpenSSH server and Hyper-V integration tools (the VM's IP shows in Hyper-V Manager)
      - restarts automatically with the host, and shuts down cleanly when the host does

.PARAMETER Name
    VM name and Linux hostname. Lowercase letters, digits and hyphens.

.PARAMETER SshPublicKey
    One or more SSH public keys: the key text ("ssh-ed25519 AAAA... comment") or a path to a .pub file.

.PARAMETER IPAddress
    Fixed IPv4 address, optionally with a prefix length (192.168.101.110 or 192.168.101.110/24;
    /24 is assumed when no prefix is given). Omit it to use DHCP.

.PARAMETER Gateway
    Default gateway for a fixed address. Defaults to this host's gateway on the chosen switch.

.PARAMETER ConsolePassword
    Optional password for logging in at the VM console (Hyper-V's VM window) if SSH ever breaks.
    Without it the account has no password at all. It is stored in plain text in the seed ISO until
    the install finishes, when the script deletes that ISO (with -NoWait, delete it yourself).

.PARAMETER NoWait
    Start the install and return immediately, without waiting to detach the ISOs and boot from disk.

.PARAMETER ListImages
    Show the Ubuntu server ISOs already on this host (the ISO cache, Hyper-V's disk folders including
    where Quick Create downloads to, and Downloads) and the releases Ubuntu offers, then stop.

.PARAMETER IsoPath
    Install from this ISO. Without it, the script reuses a matching ISO already on this host (after
    checking it against Ubuntu's checksums) or downloads the newest point release of -UbuntuRelease.

.EXAMPLE
    .\New-UbuntuVM.ps1 -ListImages

.EXAMPLE
    .\New-UbuntuVM.ps1 -Name heos-web -IPAddress 192.168.101.110 -SshPublicKey 'ssh-ed25519 AAAA... heos-vm'

.EXAMPLE
    .\New-UbuntuVM.ps1 -Name builder -SshPublicKey C:\Users\peter\.ssh\id_ed25519.pub -CpuCount 4 -MemoryGB 8 -DiskGB 60

    DHCP address, bigger machine.

.EXAMPLE
    .\New-UbuntuVM.ps1 -Name test-26 -UbuntuRelease 26.04 -IPAddress 192.168.101.120 -SshPublicKey .\key.pub -ConsolePassword (Read-Host -AsSecureString 'Console password')
#>
[CmdletBinding(DefaultParameterSetName = 'Create')]
param(
    [Parameter(Mandatory, ParameterSetName = 'Create')]
    [ValidatePattern('^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?$')]
    [string]$Name,

    [Parameter(Mandatory, ParameterSetName = 'Create')]
    [string[]]$SshPublicKey,

    # List the Ubuntu server ISOs on this host and the releases Ubuntu offers for download, then stop.
    [Parameter(Mandatory, ParameterSetName = 'List')]
    [switch]$ListImages,

    # Install from this ISO instead of finding or downloading one. Its release must match -UbuntuRelease.
    [Parameter(ParameterSetName = 'Create')]
    [string]$IsoPath,

    [ValidatePattern('^\d{1,3}(\.\d{1,3}){3}(/\d{1,2})?$')]
    [string]$IPAddress,

    [ValidatePattern('^\d{1,3}(\.\d{1,3}){3}$')]
    [string]$Gateway,

    [string[]]$DnsServers = @('192.168.30.53'),

    [string]$SearchDomain = 'home.arpa',

    [string]$SwitchName = 'LAN',

    [ValidateRange(0, 4094)]
    [int]$VlanId = 0,

    [ValidateRange(1, 64)]
    [int]$CpuCount = 2,

    [ValidateRange(1, 256)]
    [int]$MemoryGB = 2,

    [ValidateRange(10, 2048)]
    [int]$DiskGB = 20,

    [ValidatePattern('^\d{2}\.\d{2}$')]
    [string]$UbuntuRelease = '24.04',

    [ValidatePattern('^[a-z_][a-z0-9_-]{0,31}$')]
    [string]$Username = 'peter',

    [string[]]$Packages = @('linux-cloud-tools-virtual'),

    # IANA name, e.g. America/Chicago. Defaults to this host's time zone (UTC on Windows PowerShell 5.1).
    [string]$TimeZone,

    [securestring]$ConsolePassword,

    [string]$IsoCache = 'C:\ISO',

    # Folder for the VM's configuration and disk. Defaults to the host's Hyper-V default paths.
    [string]$VMPath,

    [switch]$NoWait,

    [ValidateRange(5, 240)]
    [int]$InstallTimeoutMinutes = 45
)

Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'   # Invoke-WebRequest is many times slower with a progress bar

function Write-Step([string]$Message) { Write-Host "==> $Message" -ForegroundColor Cyan }

function ConvertTo-YamlQuoted([string]$Value) { "'" + ($Value -replace "'", "''") + "'" }

function Resolve-SshPublicKey([string[]]$Keys) {
    foreach ($key in $Keys) {
        $text = if (Test-Path -LiteralPath $key -PathType Leaf) { (Get-Content -LiteralPath $key -TotalCount 1).Trim() } else { $key.Trim() }
        if ($text -notmatch '^(ssh-(ed25519|rsa|dss)|ecdsa-sha2-\S+|sk-\S+)\s+\S+') {
            throw "Not an SSH public key (or a path to one): $key"
        }
        $text
    }
}

function Resolve-TimeZone([string]$Requested) {
    if ($Requested) { return $Requested }
    $iana = $null
    $convert = [System.TimeZoneInfo].GetMethod('TryConvertWindowsIdToIanaId', [type[]]@([string], [string].MakeByRefType()))
    if ($convert -and [System.TimeZoneInfo]::TryConvertWindowsIdToIanaId([System.TimeZoneInfo]::Local.Id, [ref]$iana)) { return $iana }
    'Etc/UTC'
}

$script:ServerIsoPattern = '^ubuntu-(\d{2}\.\d{2})((?:\.\d+){0,2})-live-server-amd64\.iso$'

function ConvertTo-IsoVersion([string]$Text) {
    # "24.04" -> 24.4.0, "24.04.5" -> 24.4.5, "24.04.5.1" -> 24.4.5.1, so they sort correctly.
    $parts = @($Text.Split('.') | ForEach-Object { [int]$_ })
    while ($parts.Count -lt 3) { $parts += 0 }
    [version]($parts -join '.')
}

function Get-UbuntuIsoSearchPath([string]$CacheDir) {
    # Where ISOs usually end up on a Hyper-V host. Quick Create downloads to the ProgramData path.
    $dirs = @($CacheDir)
    try { $dirs += (Get-VMHost).VirtualHardDiskPath } catch { }
    $dirs += Join-Path $env:ProgramData 'Microsoft\Windows\Virtual Hard Disks'
    $dirs += Join-Path $env:PUBLIC 'Documents\Hyper-V\Virtual hard disks'
    $dirs += Join-Path $env:USERPROFILE 'Downloads'
    $dirs | Where-Object { $_ -and (Test-Path -LiteralPath $_ -PathType Container) } |
        ForEach-Object { (Resolve-Path -LiteralPath $_).ProviderPath.TrimEnd('\') } | Sort-Object -Unique
}

function Find-LocalUbuntuIso([string[]]$Directories) {
    foreach ($dir in $Directories) {
        foreach ($file in Get-ChildItem -LiteralPath $dir -Filter '*.iso' -File -ErrorAction SilentlyContinue) {
            if ($file.Name -match $script:ServerIsoPattern) {
                [pscustomobject]@{
                    Release = $Matches[1]
                    Version = ConvertTo-IsoVersion ($Matches[1] + $Matches[2])
                    Name    = $file.Name
                    SizeGB  = [math]::Round($file.Length / 1GB, 2)
                    Path    = $file.FullName
                }
            }
        }
    }
}

function Get-PublishedUbuntuIso([string]$Release) {
    # Every live-server ISO in the release's SHA256SUMS, newest first.
    $base = "https://releases.ubuntu.com/$Release/"
    # The server sends no Content-Type, so PowerShell 7 hands back bytes rather than text.
    $content = (Invoke-WebRequest "${base}SHA256SUMS" -UseBasicParsing).Content
    if ($content -is [byte[]]) { $content = [System.Text.Encoding]::UTF8.GetString($content) }
    $content -split "`r?`n" | ForEach-Object {
        if ($_ -match '^([0-9a-f]{64}) \*?(\S+)\s*$') {
            $hash, $file = $Matches[1], $Matches[2]
            if ($file -match $script:ServerIsoPattern) {
                [pscustomobject]@{ Hash = $hash; File = $file; Url = "$base$file"; Version = ConvertTo-IsoVersion ($Matches[1] + $Matches[2]) }
            }
        }
    } | Sort-Object Version -Descending
}

function Get-UbuntuReleaseList {
    # The releases Ubuntu currently publishes (older ones move to old-releases.ubuntu.com).
    $page = Invoke-WebRequest 'https://releases.ubuntu.com/' -UseBasicParsing
    $page.Links.href | Where-Object { $_ -match '^(\d{2}\.\d{2})/?$' } | ForEach-Object { $_.TrimEnd('/') } | Sort-Object -Unique
}

function Show-UbuntuImage([string]$CacheDir) {
    $dirs = @(Get-UbuntuIsoSearchPath $CacheDir)
    Write-Step 'Ubuntu server ISOs on this host'
    Write-Host "    searched: $($dirs -join '; ')"
    $local = @(Find-LocalUbuntuIso $dirs | Sort-Object Version -Descending)
    if ($local) { $local | Format-Table Release, Name, SizeGB, Path -AutoSize | Out-Host }
    else { Write-Host "    none found`n" }

    Write-Step 'Available to download from releases.ubuntu.com'
    $rows = foreach ($release in Get-UbuntuReleaseList) {
        $newest = Get-PublishedUbuntuIso $release | Select-Object -First 1
        if ($newest) {
            $lts = ([int]$release.Split('.')[0] % 2 -eq 0) -and ($release.EndsWith('.04'))
            [pscustomobject]@{ Release = $release; LTS = $(if ($lts) { 'yes' } else { '' }); NewestIso = $newest.File; OnThisHost = $(if ($local | Where-Object Name -eq $newest.File) { 'yes' } else { '' }) }
        }
    }
    $rows | Format-Table -AutoSize | Out-Host
    Write-Host '    Use one with  -UbuntuRelease <release>  (an ISO already on this host is reused)'
    Write-Host '    or point at a specific file with  -IsoPath <path>.'
}

function Get-UbuntuServerIso([string]$Release, [string]$CacheDir) {
    $published = @(Get-PublishedUbuntuIso $Release)
    if (-not $published) { throw "No live-server amd64 ISO listed at https://releases.ubuntu.com/$Release/" }
    $newest = $published[0]

    # Reuse an ISO already on this host (newest point release first) if its checksum checks out.
    $local = @(Find-LocalUbuntuIso (Get-UbuntuIsoSearchPath $CacheDir) | Where-Object Release -eq $Release | Sort-Object Version -Descending)
    foreach ($candidate in $local) {
        $listed = $published | Where-Object File -eq $candidate.Name | Select-Object -First 1
        if (-not $listed) {
            Write-Warning "$($candidate.Path) isn't in Ubuntu's current checksum list, so it can't be verified. Using it anyway; pass -IsoPath to choose another."
            return $candidate.Path
        }
        Write-Host "    found $($candidate.Path), verifying checksum"
        if ((Get-FileHash -LiteralPath $candidate.Path -Algorithm SHA256).Hash -eq $listed.Hash) {
            if ($candidate.Version -lt $newest.Version) {
                Write-Host "    (newer point release $($newest.File) exists; security updates are installed during setup anyway)"
            }
            return $candidate.Path
        }
        Write-Warning "$($candidate.Path) doesn't match Ubuntu's checksum (incomplete or corrupt download?). Skipping it."
    }

    $expected, $file = $newest.Hash, $newest.File
    New-Item -ItemType Directory -Force -Path $CacheDir | Out-Null
    $path = Join-Path $CacheDir $file
    $base = "https://releases.ubuntu.com/$Release/"
    Write-Host "    downloading $file (3-4 GB, this takes a while)"
    $partial = "$path.partial"
    try {
        Start-BitsTransfer -Source "$base$file" -Destination $partial -DisplayName "Ubuntu $Release ISO"
    } catch {
        Write-Host "    BITS unavailable ($($_.Exception.Message)); falling back to Invoke-WebRequest"
        Invoke-WebRequest "$base$file" -OutFile $partial -UseBasicParsing
    }
    $actual = (Get-FileHash $partial -Algorithm SHA256).Hash
    if ($actual -ne $expected) {
        Remove-Item $partial -Force
        throw "Checksum mismatch for $file (expected $expected, got $actual). The download was discarded."
    }
    Move-Item $partial $path -Force
    $path
}

function New-AutoinstallUserData {
    param(
        [string]$Hostname, [string]$Domain, [string]$User, [string[]]$Keys, [string]$Address,
        [string]$Router, [string[]]$Dns, [string[]]$ExtraPackages, [string]$Zone, [string]$PlainPassword
    )
    $q = { param($v) ConvertTo-YamlQuoted $v }
    $lines = [System.Collections.Generic.List[string]]::new()
    $lines.Add('#cloud-config')
    $lines.Add('autoinstall:')
    $lines.Add('  version: 1')
    $lines.Add('  locale: en_US.UTF-8')
    $lines.Add('  keyboard:')
    $lines.Add('    layout: us')
    $lines.Add('  network:')
    $lines.Add('    version: 2')
    $lines.Add('    ethernets:')
    $lines.Add('      lan:')
    $lines.Add('        match:')
    $lines.Add("          name: 'e*'")
    if ($Address) {
        $lines.Add('        dhcp4: false')
        $lines.Add("        addresses: [$(& $q $Address)]")
        $lines.Add('        routes:')
        $lines.Add('          - to: default')
        $lines.Add("            via: $(& $q $Router)")
    } else {
        $lines.Add('        dhcp4: true')
    }
    if ($Dns -or $Domain) {
        $lines.Add('        nameservers:')
        if ($Dns) { $lines.Add("          addresses: [$(($Dns | ForEach-Object { & $q $_ }) -join ', ')]") }
        if ($Domain) { $lines.Add("          search: [$(& $q $Domain)]") }
    }
    $lines.Add('  storage:')
    $lines.Add('    layout:')
    $lines.Add('      name: direct')
    $lines.Add('  ssh:')
    $lines.Add('    install-server: true')
    $lines.Add('    allow-pw: false')
    if ($ExtraPackages) {
        $lines.Add('  packages:')
        foreach ($p in $ExtraPackages) { $lines.Add("    - $(& $q $p)") }
    }
    $lines.Add('  updates: security')
    $lines.Add('  shutdown: poweroff')
    $lines.Add('  user-data:')
    $lines.Add("    hostname: $(& $q $Hostname)")
    if ($Domain) { $lines.Add("    fqdn: $(& $q "$Hostname.$Domain")") }
    $lines.Add('    manage_etc_hosts: true')
    $lines.Add("    timezone: $(& $q $Zone)")
    $lines.Add('    users:')
    $lines.Add("      - name: $(& $q $User)")
    $lines.Add('        groups: [adm, sudo]')
    $lines.Add('        shell: /bin/bash')
    $lines.Add("        sudo: 'ALL=(ALL) NOPASSWD:ALL'")
    if ($PlainPassword) {
        $lines.Add('        lock_passwd: false')
        $lines.Add("        plain_text_passwd: $(& $q $PlainPassword)")
    } else {
        $lines.Add('        lock_passwd: true')
    }
    $lines.Add('        ssh_authorized_keys:')
    foreach ($k in $Keys) { $lines.Add("          - $(& $q $k)") }
    ($lines -join "`n") + "`n"
}

function New-SeedIso([string]$Path, [hashtable]$Files) {
    # A NoCloud seed: an ISO 9660 + Joliet volume labelled "cidata", built with Windows' own IMAPI2.
    $staging = Join-Path ([System.IO.Path]::GetTempPath()) ("cidata-" + [guid]::NewGuid())
    New-Item -ItemType Directory -Path $staging | Out-Null
    try {
        $utf8 = New-Object System.Text.UTF8Encoding($false)
        foreach ($f in $Files.GetEnumerator()) {
            [System.IO.File]::WriteAllText((Join-Path $staging $f.Key), $f.Value, $utf8)
        }
        if (-not ('CidataIsoWriter' -as [type])) {
            Add-Type -TypeDefinition @'
using System;
using System.IO;
using System.Runtime.InteropServices;
using System.Runtime.InteropServices.ComTypes;
public static class CidataIsoWriter {
    public static void Write(string path, object stream, int blockSize, int totalBlocks) {
        IStream source = (IStream)stream;
        byte[] buffer = new byte[blockSize];
        IntPtr read = Marshal.AllocHGlobal(sizeof(int));
        try {
            using (FileStream target = File.Create(path)) {
                while (totalBlocks-- > 0) {
                    source.Read(buffer, blockSize, read);
                    target.Write(buffer, 0, Marshal.ReadInt32(read));
                }
            }
        } finally {
            Marshal.FreeHGlobal(read);
        }
    }
}
'@
        }
        $fsi = New-Object -ComObject IMAPI2FS.MsftFileSystemImage
        $fsi.FileSystemsToCreate = 3          # ISO 9660 + Joliet
        $fsi.VolumeName = 'cidata'
        $fsi.Root.AddTree($staging, $false)
        $image = $fsi.CreateResultImage()
        [CidataIsoWriter]::Write($Path, $image.ImageStream, $image.BlockSize, $image.TotalBlocks)
    } finally {
        Remove-Item $staging -Recurse -Force -ErrorAction SilentlyContinue
    }
}

function Wait-Until([scriptblock]$Condition, [int]$TimeoutSeconds, [string]$Activity) {
    $deadline = (Get-Date).AddSeconds($TimeoutSeconds)
    while ((Get-Date) -lt $deadline) {
        if (& $Condition) { return $true }
        Write-Host -NoNewline '.'
        Start-Sleep -Seconds 10
    }
    Write-Host ''
    Write-Warning "Timed out after $([int]($TimeoutSeconds / 60)) minutes waiting for: $Activity"
    $false
}

# ---------------------------------------------------------------------------------------------
# Checks: fail before anything is created.
# ---------------------------------------------------------------------------------------------
if ($ListImages) {
    Show-UbuntuImage $IsoCache
    return
}

Write-Step 'Checking settings'
if ($IsoPath) {
    if (-not (Test-Path -LiteralPath $IsoPath -PathType Leaf)) { throw "No such ISO: $IsoPath" }
    $IsoPath = (Resolve-Path -LiteralPath $IsoPath).ProviderPath
    # Take the release from the file name so the VM notes and summary are right.
    if ((Split-Path $IsoPath -Leaf) -match $script:ServerIsoPattern) { $UbuntuRelease = $Matches[1] }
    else { Write-Warning "$IsoPath doesn't look like an Ubuntu live-server ISO. Autoinstall needs one." }
}
if (Get-VM -Name $Name -ErrorAction SilentlyContinue) { throw "A VM named '$Name' already exists." }
if (-not (Get-VMSwitch -Name $SwitchName -ErrorAction SilentlyContinue)) {
    throw "No Hyper-V switch named '$SwitchName'. Switches here: $((Get-VMSwitch).Name -join ', ')"
}
$keys = @(Resolve-SshPublicKey $SshPublicKey)
$zone = Resolve-TimeZone $TimeZone

$address = $null
if ($IPAddress) {
    $address = if ($IPAddress.Contains('/')) { $IPAddress } else { "$IPAddress/24" }
    $bareIp = $address.Split('/')[0]
    if (Test-Connection -ComputerName $bareIp -Count 1 -Quiet) { throw "$bareIp already answers on the network. Pick a free address." }
    if (-not $Gateway) {
        $config = Get-NetIPConfiguration -InterfaceAlias "vEthernet ($SwitchName)" -ErrorAction SilentlyContinue
        $Gateway = if ($config -and $config.IPv4DefaultGateway) { $config.IPv4DefaultGateway[0].NextHop }
        if (-not $Gateway) { throw "Couldn't work out the gateway for switch '$SwitchName'. Pass -Gateway." }
    }
}

$plainPassword = $null
if ($ConsolePassword) {
    $plainPassword = [System.Net.NetworkCredential]::new('', $ConsolePassword).Password
}

$vmHost = Get-VMHost
$vmRoot = if ($VMPath) { $VMPath } else { $vmHost.VirtualMachinePath }
$diskDir = if ($VMPath) { Join-Path $VMPath $Name } else { $vmHost.VirtualHardDiskPath }
$vhdPath = Join-Path $diskDir "$Name.vhdx"
if (Test-Path $vhdPath) { throw "$vhdPath already exists." }

Write-Host "    VM        $Name ($CpuCount vCPU, $MemoryGB GB RAM, $DiskGB GB disk) on switch '$SwitchName'$(if ($VlanId) { ", VLAN $VlanId" })"
Write-Host "    Network   $(if ($address) { "$address via $Gateway" } else { 'DHCP' }), DNS $($DnsServers -join ', ')$(if ($SearchDomain) { ", search $SearchDomain" })"
Write-Host "    Ubuntu    $UbuntuRelease, user '$Username' ($($keys.Count) SSH key(s)), time zone $zone"

# ---------------------------------------------------------------------------------------------
# Media
# ---------------------------------------------------------------------------------------------
Write-Step "Getting the Ubuntu $UbuntuRelease server ISO"
$installerIso = if ($IsoPath) { Write-Host "    using $IsoPath"; $IsoPath } else { Get-UbuntuServerIso -Release $UbuntuRelease -CacheDir $IsoCache }

Write-Step 'Building the autoinstall seed ISO'
$userData = New-AutoinstallUserData -Hostname $Name -Domain $SearchDomain -User $Username -Keys $keys `
    -Address $address -Router $Gateway -Dns $DnsServers -ExtraPackages $Packages -Zone $zone -PlainPassword $plainPassword
$metaData = "instance-id: $Name-$([guid]::NewGuid().ToString('N').Substring(0, 8))`nlocal-hostname: $Name`n"
New-Item -ItemType Directory -Force -Path $diskDir | Out-Null
$seedIso = Join-Path $diskDir "$Name-cidata.iso"
New-SeedIso -Path $seedIso -Files @{ 'user-data' = $userData; 'meta-data' = $metaData }

# ---------------------------------------------------------------------------------------------
# VM
# ---------------------------------------------------------------------------------------------
Write-Step 'Creating the VM'
$vm = New-VM -Name $Name -Generation 2 -MemoryStartupBytes ($MemoryGB * 1GB) -Path $vmRoot `
    -NewVHDPath $vhdPath -NewVHDSizeBytes ($DiskGB * 1GB) -SwitchName $SwitchName
Set-VM -VM $vm -ProcessorCount $CpuCount -StaticMemory -AutomaticStartAction Start -AutomaticStopAction ShutDown `
    -AutomaticCheckpointsEnabled $false -Notes "Ubuntu $UbuntuRelease, created $(Get-Date -Format s) by New-UbuntuVM.ps1"
Set-VMFirmware -VM $vm -EnableSecureBoot On -SecureBootTemplate MicrosoftUEFICertificateAuthority
if ($VlanId) { Set-VMNetworkAdapterVlan -VM $vm -Access -VlanId $VlanId }
Enable-VMIntegrationService -VM $vm -Name 'Guest Service Interface' -ErrorAction SilentlyContinue
Add-VMDvdDrive -VM $vm -Path $installerIso
Add-VMDvdDrive -VM $vm -Path $seedIso
$installerDrive = Get-VMDvdDrive -VM $vm | Where-Object Path -eq $installerIso
Set-VMFirmware -VM $vm -FirstBootDevice $installerDrive

Write-Step 'Starting the install'
Start-VM -VM $vm
Start-Process vmconnect.exe -ArgumentList 'localhost', $Name

Write-Host ''
Write-Host '    In the VM window, wait for "Continue with autoinstall? (yes|no)",' -ForegroundColor Yellow
Write-Host '    type  yes  and press Enter. The rest runs by itself (usually 5-15 minutes).' -ForegroundColor Yellow
Write-Host ''

if ($NoWait) {
    Write-Host "When the VM has powered off, finish with:"
    Write-Host "    Get-VMDvdDrive -VMName $Name | Remove-VMDvdDrive"
    Write-Host "    Set-VMFirmware -VMName $Name -FirstBootDevice (Get-VMHardDiskDrive -VMName $Name)"
    Write-Host "    Remove-Item '$seedIso'; Start-VM $Name"
    return
}

# ---------------------------------------------------------------------------------------------
# Finish: detach media, boot from disk, wait for SSH.
# ---------------------------------------------------------------------------------------------
Write-Step 'Waiting for the install to finish (the VM powers off when done)'
Start-Sleep -Seconds 30
$finished = Wait-Until { (Get-VM -Name $Name).State -eq 'Off' } ($InstallTimeoutMinutes * 60) 'the install to power off the VM'
Write-Host ''
if (-not $finished) {
    Write-Warning "The VM is still running. Check the VM window. Once it is off, rerun the cleanup shown by -NoWait."
    return
}

Write-Step 'Detaching install media and booting from disk'
Get-VMDvdDrive -VM $vm | Remove-VMDvdDrive
Remove-Item $seedIso -Force
Set-VMFirmware -VM $vm -FirstBootDevice (Get-VMHardDiskDrive -VM $vm)
Start-VM -VM $vm

Write-Step 'Waiting for SSH'
$script:sshIp = if ($address) { $address.Split('/')[0] } else { $null }
$up = Wait-Until {
    if (-not $script:sshIp) {
        # DHCP: Hyper-V learns the address from the guest's integration tools.
        $script:sshIp = (Get-VMNetworkAdapter -VMName $Name).IPAddresses |
            Where-Object { $_ -match '^\d+\.\d+\.\d+\.\d+$' } | Select-Object -First 1
    }
    $script:sshIp -and (Test-NetConnection -ComputerName $script:sshIp -Port 22 -WarningAction SilentlyContinue -InformationLevel Quiet)
} 600 'SSH to come up'
$sshIp = $script:sshIp
Write-Host ''

if ($up) {
    Write-Host "Done. $Name is up at $sshIp." -ForegroundColor Green
    Write-Host "    ssh $Username@$sshIp"
} else {
    Write-Warning "$Name booted but SSH didn't answer yet. Look at the VM window, or try: ssh $Username@$(if ($sshIp) { $sshIp } else { '<address>' })"
}
