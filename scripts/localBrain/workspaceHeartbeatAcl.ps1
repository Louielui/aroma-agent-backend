[CmdletBinding()]
param([ValidateSet('Provision','Inspect','Fixture')][string] $Mode = 'Inspect')
Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'

$owner = [Security.Principal.WindowsIdentity]::GetCurrent().User
$service = 'S-1-5-80-949002174-267234052-1105664803-670341952-899816923'
$admin = 'S-1-5-32-544'
$system = 'S-1-5-18'
$full = [int][Security.AccessControl.FileSystemRights]::FullControl
$read = 0x120089
$allowed = @{ $admin = $full; $system = $full; $service = $read; $owner.Value = $full }
$fixture = $null
if ($Mode -eq 'Fixture') {
    $fixture = Join-Path ([IO.Path]::GetTempPath()) ('owner-heartbeat-' + [Guid]::NewGuid().ToString('N'))
    [IO.Directory]::CreateDirectory($fixture) | Out-Null
    $root = $fixture
} else {
    $expectedOwner = [Security.Principal.NTAccount]::new($env:COMPUTERNAME,'louis').Translate([Security.Principal.SecurityIdentifier])
    if ($owner.Value -ne $expectedOwner.Value) { throw 'HeartbeatOwnerIdentityRequired' }
    $root = 'C:\Aroma\local-brain-runtime\phase1-pilot\spool\responses'
}
for ($parent = Get-Item -LiteralPath $root -Force; $null -ne $parent; $parent = $parent.Parent) {
    if ($parent -isnot [IO.DirectoryInfo] -or ($parent.Attributes -band [IO.FileAttributes]::ReparsePoint)) {
        throw 'HeartbeatParentRedirected'
    }
}
function Confirm-Slot([string] $File) {
    $entry = Get-Item -LiteralPath $File -Force
    if ($entry.PSIsContainer -or ($entry.Attributes -band [IO.FileAttributes]::ReparsePoint)) { throw 'HeartbeatSlotRedirected' }
    $acl = Get-Acl -LiteralPath $File
    if (!$acl.AreAccessRulesProtected -or $acl.GetOwner([Security.Principal.SecurityIdentifier]).Value -ne $owner.Value) {
        throw 'HeartbeatAclUnconfirmed'
    }
    $observed = @{}
    foreach ($rule in $acl.GetAccessRules($true,$true,[Security.Principal.SecurityIdentifier])) {
        $sid = $rule.IdentityReference.Value
        if (!$allowed.ContainsKey($sid) -or $observed.ContainsKey($sid) -or $rule.AccessControlType -ne 'Allow' -or
            [int]$rule.FileSystemRights -ne $allowed[$sid] -or $rule.IsInherited -or $rule.InheritanceFlags -ne 'None') {
            throw 'HeartbeatAclUnconfirmed'
        }
        $observed[$sid] = $true
    }
    if ($observed.Count -ne $allowed.Count) { throw 'HeartbeatAclUnconfirmed' }
    $acl.GetSecurityDescriptorSddlForm([Security.AccessControl.AccessControlSections]::Access)
}

function New-Slot([string] $file) {
    $security = [Security.AccessControl.FileSecurity]::new()
    $security.SetOwner($owner)
    $security.SetAccessRuleProtection($true,$false)
    foreach ($key in $allowed.Keys) {
        $sid = [Security.Principal.SecurityIdentifier]::new($key)
        $rights = [Security.AccessControl.FileSystemRights]$allowed[$key]
        $security.AddAccessRule([Security.AccessControl.FileSystemAccessRule]::new($sid,$rights,'Allow'))
    }
    # Set the DACL at exclusive creation. An ordinary reply's inherited
    # DELETE permission must never exist on a heartbeat, even briefly.
    $new = [IO.FileSystemAclExtensions]::Create([IO.FileInfo]::new($file),'CreateNew','WriteData','None',4096,'None',$security)
    $new.Dispose()
}

$files = @('workspace-ready.json','workspace-ready-alt.json') | ForEach-Object { Join-Path $root $_ }
try {
    foreach ($file in $files) {
        if (!(Test-Path -LiteralPath $file) -and $Mode -ne 'Inspect') {
            New-Slot $file
        }
        $baseline = Confirm-Slot $file
        if ($Mode -eq 'Fixture') {
            $data = [Text.Encoding]::UTF8.GetBytes('fixture')
            $held = [IO.File]::Open($file,'Open','ReadWrite','Read')
            try { $held.Write($data); $held.SetLength($data.Length); $held.SetLength(0) } finally { $held.Dispose() }
            if ((Confirm-Slot $file) -cne $baseline) { throw 'HeartbeatAclChangedOnUpdate' }
            [IO.File]::Delete($file)
            [IO.File]::WriteAllText($file,'unprotected replacement')
            $refused = $false
            try { $null = Confirm-Slot $file } catch { $refused = $true }
            if (!$refused) { throw 'UnprotectedReplacementNotRefused' }
            [IO.File]::Delete($file)
            New-Slot $file
            if ((Confirm-Slot $file) -cne $baseline) { throw 'HeartbeatRecreationAclChanged' }
        }
    }
    [ordered]@{mode=$Mode;slots=$files.Count;protectedDacl=$true;serviceReadOnly=$true} | ConvertTo-Json -Compress
} finally {
    if ($fixture -and [IO.Directory]::Exists($fixture)) {
        foreach ($file in $files) { if ([IO.File]::Exists($file)) { [IO.File]::Delete($file) } }
        [IO.Directory]::Delete($fixture)
    }
}
