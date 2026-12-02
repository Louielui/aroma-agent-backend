[CmdletBinding()]
param([ValidateSet('Inspect','Fixture')][string] $Mode='Inspect')
Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'
Add-Type -TypeDefinition @'
using System;
using System.ComponentModel;
using System.Runtime.InteropServices;
using System.Security.Principal;
using Microsoft.Win32.SafeHandles;

public static class OwnerWorkspaceTokenReadOnly {
    [StructLayout(LayoutKind.Sequential)] struct Luid { public uint Low; public int High; }
    [StructLayout(LayoutKind.Sequential)] struct Request {
        public uint DesiredAccess;
        public IntPtr PrincipalSelfSid, ObjectTypeList;
        public uint ObjectTypeListLength;
        public IntPtr OptionalArguments;
    }
    [StructLayout(LayoutKind.Sequential)] struct Reply {
        public uint Count;
        public IntPtr Granted, Sacl, Error;
    }
    public sealed class Result {
        public uint Requested {get; set;}
        public uint Granted {get; set;}
        public int Win32 {get; set;}
        public string Decision {get; set;}
    }
    [DllImport("kernel32.dll",SetLastError=true)] static extern SafeProcessHandle OpenProcess(uint rights,bool inherit,int pid);
    [DllImport("kernel32.dll",SetLastError=true)]
    static extern bool GetProcessTimes(SafeProcessHandle process,out long created,out long exited,out long kernel,out long user);
    [DllImport("advapi32.dll",SetLastError=true)]
    static extern bool OpenProcessToken(SafeProcessHandle process,uint rights,out SafeAccessTokenHandle token);
    [DllImport("authz.dll",CharSet=CharSet.Unicode,ExactSpelling=true,SetLastError=true)]
    static extern bool AuthzInitializeResourceManager(uint flags,IntPtr check,IntPtr compute,IntPtr free,string name,out IntPtr manager);
    [DllImport("authz.dll",ExactSpelling=true,SetLastError=true)]
    static extern bool AuthzInitializeContextFromToken(uint flags,SafeAccessTokenHandle token,IntPtr manager,IntPtr expiry,Luid id,IntPtr args,out IntPtr context);
    [DllImport("authz.dll",ExactSpelling=true,SetLastError=true)]
    static extern bool AuthzAccessCheck(uint flags,IntPtr context,ref Request request,IntPtr audit,[In] byte[] descriptor,
        IntPtr optional,uint optionalCount,ref Reply reply,IntPtr cachedResult);
    [DllImport("authz.dll",ExactSpelling=true)] static extern bool AuthzFreeContext(IntPtr context);
    [DllImport("authz.dll",ExactSpelling=true)] static extern bool AuthzFreeResourceManager(IntPtr manager);

    static Win32Exception Error(string stage) { return new Win32Exception(Marshal.GetLastWin32Error(),stage); }

    public sealed class Context : IDisposable {
        IntPtr manager, context;
        public Context(int pid,long expectedCreated,string expectedUser,string expectedGroup) {
            using (var process = OpenProcess(0x1000,false,pid)) {
                if (process.IsInvalid) throw Error("open_process");
                if (!GetProcessTimes(process,out long created,out _,out _,out _)) throw Error("process_creation");
                if (Math.Abs(created-expectedCreated)>=10) throw new InvalidOperationException("process_creation_mismatch");
                if (!OpenProcessToken(process,0x0008,out var token)) throw Error("open_token_query");
                using (token) {
                    using (var primary = new WindowsIdentity(token.DangerousGetHandle())) {
                        if (primary.User == null || primary.User.Value != expectedUser)
                            throw new InvalidOperationException("token_user_mismatch");
                        bool present=false;
                        foreach(var group in primary.Groups) if(group.Value==expectedGroup) present=true;
                        if(!present) throw new InvalidOperationException("token_group_mismatch");
                    }
                    if(!AuthzInitializeResourceManager(1,IntPtr.Zero,IntPtr.Zero,IntPtr.Zero,"Phase1ReadOnly",out manager))
                        throw Error("authz_resource_manager");
                    if(!AuthzInitializeContextFromToken(0,token,manager,IntPtr.Zero,new Luid(),IntPtr.Zero,out context)) {
                        var error=Error("authz_context_from_query");
                        Dispose();
                        throw error;
                    }
                }
            }
        }
        public Result Check(byte[] descriptor,uint access) {
            if(context==IntPtr.Zero) throw new ObjectDisposedException("Context");
            var buffer=Marshal.AllocHGlobal(12);
            try {
                var request=new Request { DesiredAccess=access };
                var reply=new Reply { Count=1, Granted=buffer, Sacl=IntPtr.Add(buffer,4), Error=IntPtr.Add(buffer,8) };
                Marshal.WriteInt32(reply.Granted,0);
                Marshal.WriteInt32(reply.Sacl,0);
                Marshal.WriteInt32(reply.Error,-1);
                if(!AuthzAccessCheck(0,context,ref request,IntPtr.Zero,descriptor,IntPtr.Zero,0,ref reply,IntPtr.Zero))
                    throw Error("authz_access_check");
                var code=Marshal.ReadInt32(reply.Error);
                var granted=unchecked((uint)Marshal.ReadInt32(reply.Granted));
                return new Result { Requested=access, Granted=granted, Win32=code,
                    Decision=code==0 && (granted&access)==access ? "allow" : code==5 ? "deny" : "unknown" };
            } finally { Marshal.FreeHGlobal(buffer); }
        }
        public void Dispose() {
            if(context!=IntPtr.Zero){AuthzFreeContext(context);context=IntPtr.Zero;}
            if(manager!=IntPtr.Zero){AuthzFreeResourceManager(manager);manager=IntPtr.Zero;}
        }
    }
}
'@

function Binding {
    $configuration = Get-CimInstance Win32_Service -Filter "Name='AromaXiangXiangBackend'"
    $listeners = @(Get-NetTCPConnection -State Listen -LocalPort 8090)
    if ($configuration.State -ne 'Running' -or $configuration.StartName -ne 'NT AUTHORITY\LocalService' -or
        $configuration.PathName.Trim('"') -ine 'C:\ProgramData\AromaXiangXiang\service-v2\AromaXiangXiangBackend.exe' -or
        $listeners.Count -ne 1 -or $listeners[0].LocalAddress -cne '127.0.0.1') { throw 'LiveServiceIdentityChanged' }
    $process = Get-CimInstance Win32_Process -Filter ('ProcessId=' + $listeners[0].OwningProcess)
    $health = (Invoke-WebRequest 'http://127.0.0.1:8090/health' -TimeoutSec 5 -MaximumRedirection 0).Content |
        ConvertFrom-Json -DateKind String
    if ($process.Name -ne 'node.exe' -or $process.ParentProcessId -ne $configuration.ProcessId -or
        $process.SessionId -ne 0 -or $health.status -ne 'ok' -or $health.service -ne 'aroma-hub' -or
        $health.bootCommit -cnotmatch '^[a-f0-9]{40}$' -or !$health.bootedAt) { throw 'LiveBootIdentityChanged' }
    [ordered]@{servicePid=$configuration.ProcessId;nodePid=$process.ProcessId;
        created=$process.CreationDate.ToFileTimeUtc().ToString();boot=$health.bootCommit;bootedAt=$health.bootedAt}
}

function Expect($Context, [string] $File, [uint32] $Mask, [string] $Decision) {
    $entry = Get-Item -LiteralPath $File -Force
    if ($entry.Attributes -band [IO.FileAttributes]::ReparsePoint) { throw 'WorkspaceProofPathRedirected' }
    $acl = (Get-Acl -LiteralPath $File).GetSecurityDescriptorBinaryForm()
    $value = $Context.Check($acl,$Mask)
    $win32 = if ($Decision -eq 'allow') { 0 } else { 5 }
    if ($value.Decision -cne $Decision -or $value.Win32 -ne $win32) { throw 'WorkspaceEffectiveChannelPermissionUnconfirmed' }
}

if ($Mode -eq 'Fixture') {
    $identity = [Security.Principal.WindowsIdentity]::GetCurrent()
    $p = Get-Process -Id $PID
    $context = [OwnerWorkspaceTokenReadOnly+Context]::new($PID,$p.StartTime.ToFileTimeUtc(),$identity.User.Value,'S-1-1-0')
    try {
        $sd = [Security.AccessControl.RawSecurityDescriptor]::new("O:$($identity.User.Value)G:SYD:(D;;0x2;;;$($identity.User.Value))(A;;0x1;;;$($identity.User.Value))")
        $binary = [byte[]]::new($sd.BinaryLength)
        $sd.GetBinaryForm($binary,0)
        if ($context.Check($binary,1).Decision -ne 'allow' -or $context.Check($binary,2).Win32 -ne 5) { throw 'AuthzFixtureFailed' }
        '{"mode":"Fixture","tokenQuery":true,"allowed":true,"denied":true}'
    } finally { $context.Dispose() }
    return
}

$serviceSid = 'S-1-5-80-949002174-267234052-1105664803-670341952-899816923'
$logonSid = 'S-1-5-19'
$pilot = 'C:\Aroma\local-brain-runtime\phase1-pilot'
$spool = Join-Path $pilot 'spool'
$private = 'C:\Users\louis\AppData\Local\XiangxiangOwnerWorkspace'
$first = Binding
$context = [OwnerWorkspaceTokenReadOnly+Context]::new($first.nodePid,[long]$first.created,$logonSid,$serviceSid)
try {
    $null = & (Join-Path $PSScriptRoot '..\localBrain\workspaceHeartbeatAcl.ps1') -Mode Inspect
    foreach ($folder in @('C:\Aroma\local-brain-runtime',$pilot,$spool,"$spool\requests","$spool\responses")) {
        Expect $context $folder 0x40 'deny'
    }
    Expect $context "$spool\requests" 0x22 'allow'
    Expect $context "$spool\responses" 0x20 'allow'
    Expect $context "$spool\responses" 2 'deny'
    foreach ($leaf in @("$spool\key.hex","$spool\responses\workspace-ready.json","$spool\responses\workspace-ready-alt.json")) {
        Expect $context $leaf 0x120089 'allow'
        Expect $context $leaf 2 'deny'
        Expect $context $leaf 0x10000 'deny'
    }
    foreach ($leaf in @("$spool\responses\guest.jsonl","$spool\responses\engines.jsonl","$spool\responses\turns.jsonl")) {
        foreach ($mask in @(1,2,0x10000)) { Expect $context $leaf $mask 'deny' }
    }
    foreach ($folder in @($private,'C:\Aroma\local-brain-runtime\owner-workspace-v1')) {
        foreach ($mask in @(1,2,0x40,0x10000)) { Expect $context $folder $mask 'deny' }
    }
    $last = Binding
    if (($last | ConvertTo-Json -Compress) -cne ($first | ConvertTo-Json -Compress)) { throw 'WorkspaceTokenBindingChanged' }
    $last['verified'] = $true
    $last['logonSid'] = $logonSid
    $last['serviceSid'] = $serviceSid
    $last | ConvertTo-Json -Compress
} finally { $context.Dispose() }
