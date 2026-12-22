[CmdletBinding()]
param(
  [ValidateSet('CompileHelpers', 'Readiness', 'Certify', 'StressFixture')][string]$Mode = 'Readiness',
  [string]$SourceRoot,
  [string]$EvidencePath,
  [int64]$ObservationRevision = 1,
  [ValidateSet('none','administrator-authority','observer-start','observer-operational','resource-allocation','proof-one-entry','proof-one-completion','cleanup-first-attempt')][string]$FailureBoundary = 'none',
  [string]$FixtureRoot
)

$ErrorActionPreference = 'Stop'
Set-StrictMode -Version Latest
if (-not $SourceRoot) { $SourceRoot = Split-Path -Parent $PSScriptRoot }

$projectPath = Join-Path $SourceRoot 'tools\windows-publication-broker\OrbitPublicationBroker.csproj'
$buildRoot = Join-Path $SourceRoot '.orbit\tmp\windows-publication-broker-build'
$reproRoot = Join-Path $SourceRoot '.orbit\tmp\windows-publication-broker-repro-build'
$builtExecutable = Join-Path $buildRoot 'OrbitPublicationBroker.exe'
$requiredCommands = @('client','commands','direct-probe','external-probe','inspect-root','probe-service','self-test','service','spawn-restricted-probe','validate-policy')
$requiredProofGroups = @('identityAccessIsolation','unrelatedServiceAndTokenRejection','restartInvalidation','aliasCanonicalization','driftAndRollback')
$requiredHarnessFunctions = @('Invoke-IdentityAccessIsolationProof','Invoke-UnrelatedServiceAndTokenProof','Invoke-RestartInvalidationProof','Invoke-AliasCanonicalizationProof','Invoke-DriftProof','Invoke-CertificationRollback')
$requiredPureCertificationHelpers = @(
  'ConvertTo-StableObject','ConvertTo-StableJson','Get-TextSha256','New-RandomCredential','Get-FileSha256','Get-SourceCommit','Test-IsElevated','Initialize-EmbeddedHelpers',
  'New-Assertion','New-ProofResult','Test-AllProofsPassed','Seal-Receipt','Test-HarnessCompleteness','New-BrokerConfig','New-QueueDatabaseAuditConfiguration','Get-QueueDatabasePath','Test-QueueDatabaseAuditPassed'
)
$certificationBootstrapBranchInventory = @(
  'administrator-authority-rejected',
  'observer-start-failed',
  'observer-operationality-failed',
  'resource-allocation-failed',
  'proof-one-entry-failed',
  'proof-one-completion-failed',
  'bootstrap-complete',
  'cleanup-complete',
  'cleanup-failed',
  'blocked-receipt-sealed'
)

function ConvertTo-StableObject {
  param([Parameter(ValueFromPipeline = $true)]$Value)
  if ($null -eq $Value) { return $null }
  if ($Value -is [string] -or $Value.GetType().IsValueType) { return $Value }
  if ($Value -is [Collections.IDictionary]) {
    $ordered = [ordered]@{}
    foreach ($key in @($Value.Keys | Sort-Object)) { $ordered[$key] = ConvertTo-StableObject $Value[$key] }
    return $ordered
  }
  if ($Value -is [pscustomobject]) {
    $ordered = [ordered]@{}
    foreach ($property in @($Value.PSObject.Properties | Sort-Object Name)) { $ordered[$property.Name] = ConvertTo-StableObject $property.Value }
    return [pscustomobject]$ordered
  }
  if ($Value -is [Collections.IEnumerable] -and $Value -isnot [string]) { return @($Value | ForEach-Object { ConvertTo-StableObject $_ }) }
  return $Value
}

function ConvertTo-StableJson { param($Value,[int]$Depth=50); return (ConvertTo-StableObject $Value | ConvertTo-Json -Depth $Depth -Compress) }

function Get-TextSha256 {
  param([Parameter(Mandatory=$true)][string]$Value)
  $sha = [Security.Cryptography.SHA256]::Create()
  try { return ([BitConverter]::ToString($sha.ComputeHash([Text.Encoding]::UTF8.GetBytes($Value))).Replace('-','').ToLowerInvariant()) } finally { $sha.Dispose() }
}
function New-RandomCredential {
  $bytes=New-Object byte[] 32;$rng=[Security.Cryptography.RandomNumberGenerator]::Create()
  try{$rng.GetBytes($bytes);return [Convert]::ToBase64String($bytes)}finally{$rng.Dispose();[Array]::Clear($bytes,0,$bytes.Length)}
}
function Get-FileSha256 {
  param([string]$LiteralPath)
  $stream = [IO.File]::OpenRead($LiteralPath)
  $sha = [Security.Cryptography.SHA256]::Create()
  try {
    return ([BitConverter]::ToString($sha.ComputeHash($stream))).Replace('-', '').ToLowerInvariant()
  } finally {
    $sha.Dispose()
    $stream.Dispose()
  }
}

function Write-JsonFile {
  param([string]$LiteralPath,$Value)
  $parent = Split-Path -Parent $LiteralPath
  if ($parent) { [IO.Directory]::CreateDirectory($parent) | Out-Null }
  [IO.File]::WriteAllText($LiteralPath,((ConvertTo-StableObject $Value | ConvertTo-Json -Depth 50)+[Environment]::NewLine),(New-Object Text.UTF8Encoding($false)))
}

function Get-SourceCommit {
  $commit = (& git -C $SourceRoot rev-parse HEAD 2>$null | Out-String).Trim()
  if ($LASTEXITCODE -ne 0 -or $commit -notmatch '^[0-9a-f]{40}$') { throw 'Source commit is unavailable' }
  return $commit
}
function Test-IsElevated {
  $principal = [Security.Principal.WindowsPrincipal][Security.Principal.WindowsIdentity]::GetCurrent()
  return $principal.IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)
}

function Initialize-EmbeddedHelpers {
  if (-not ('Orbit.PublicationBroker.Privilege' -as [type])) {
    Add-Type -TypeDefinition @'
using System;
using System.ComponentModel;
using System.Runtime.InteropServices;
namespace Orbit.PublicationBroker {
  public static class Privilege {
    [StructLayout(LayoutKind.Sequential)] struct Luid { public uint Low; public int High; }
    [StructLayout(LayoutKind.Sequential)] struct TokenPrivileges { public uint Count; public Luid Luid; public uint Attributes; }
    [DllImport("kernel32.dll")] static extern IntPtr GetCurrentProcess();
    [DllImport("advapi32.dll", SetLastError=true)] static extern bool OpenProcessToken(IntPtr p,uint a,out IntPtr t);
    [DllImport("advapi32.dll", CharSet=CharSet.Unicode, SetLastError=true)] static extern bool LookupPrivilegeValue(string s,string n,out Luid l);
    [DllImport("advapi32.dll", SetLastError=true)] static extern bool AdjustTokenPrivileges(IntPtr t,bool d,ref TokenPrivileges s,uint l,IntPtr p,IntPtr r);
    [DllImport("kernel32.dll")] static extern bool CloseHandle(IntPtr h);
    public static void Enable(string name) {
      IntPtr token;
      if (!OpenProcessToken(GetCurrentProcess(),0x28u,out token)) throw new Win32Exception(Marshal.GetLastWin32Error());
      try { Luid luid; if (!LookupPrivilegeValue(null,name,out luid)) throw new Win32Exception(Marshal.GetLastWin32Error());
        TokenPrivileges state=new TokenPrivileges(); state.Count=1; state.Luid=luid; state.Attributes=2;
        if (!AdjustTokenPrivileges(token,false,ref state,0,IntPtr.Zero,IntPtr.Zero)) throw new Win32Exception(Marshal.GetLastWin32Error());
        int error=Marshal.GetLastWin32Error(); if(error!=0) throw new Win32Exception(error); } finally { CloseHandle(token); }
    }
  }
  public static class PathIdentity {
    [DllImport("kernel32.dll",CharSet=CharSet.Unicode,SetLastError=true)] static extern uint GetShortPathName(string v,System.Text.StringBuilder o,uint s);
    public static string GetShort(string value) { System.Text.StringBuilder output=new System.Text.StringBuilder(32768); uint length=GetShortPathName(value,output,(uint)output.Capacity); return length==0||length>=output.Capacity?null:output.ToString(); }
  }
}
'@
  }
  $types=@('Orbit.PublicationBroker.Privilege','Orbit.PublicationBroker.PathIdentity')
  $missing=@($types|Where-Object{-not($_-as[type])})
  return [pscustomobject][ordered]@{addTypeBlocksCompiled=1;helperTypes=$types;complete=($missing.Count-eq 0);missingTypes=$missing}
}

function Enable-TokenPrivilege {
  param([string]$Name)
  $helpers=Initialize-EmbeddedHelpers
  if(-not$helpers.complete){throw 'Embedded certification helpers did not compile completely'}
  [Orbit.PublicationBroker.Privilege]::Enable($Name)
}

function Invoke-CompileHelpers {
  $helpers=Initialize-EmbeddedHelpers
  $desktopWindowsPowerShell=$PSVersionTable.PSEdition-eq'Desktop'-and$PSVersionTable.PSVersion.Major-eq 5
  $hostExecutable=[Diagnostics.Process]::GetCurrentProcess().MainModule.FileName
  $result=[ordered]@{mode='compile-helpers';hostExecutable=$hostExecutable;powerShellEdition=$PSVersionTable.PSEdition;powerShellMajor=$PSVersionTable.PSVersion.Major;windowsPowerShell51=$desktopWindowsPowerShell;addTypeBlocksCompiled=$helpers.addTypeBlocksCompiled;helperTypes=$helpers.helperTypes;missingTypes=$helpers.missingTypes;complete=($desktopWindowsPowerShell-and$helpers.complete);machineMutationsPerformed=$false}
  ConvertTo-StableObject $result|ConvertTo-Json -Depth 10
  if(-not$result.complete){exit 1}
}

function Build-Broker {
  & dotnet publish $projectPath -c Release -r win-x64 --self-contained false -o $buildRoot /p:ContinuousIntegrationBuild=true /p:Deterministic=true | Out-Null
  if ($LASTEXITCODE -ne 0 -or -not (Test-Path $builtExecutable)) { throw 'Deterministic broker publish failed' }
  $first = Get-FileSha256 $builtExecutable
  & dotnet publish $projectPath -c Release -r win-x64 --self-contained false -o $reproRoot /p:ContinuousIntegrationBuild=true /p:Deterministic=true | Out-Null
  $secondFile = Join-Path $reproRoot 'OrbitPublicationBroker.exe'
  if ($LASTEXITCODE -ne 0 -or -not (Test-Path $secondFile)) { throw 'Broker reproducibility publish failed' }
  $second = Get-FileSha256 $secondFile
  if ($first -ne $second) { throw 'Broker artifact is not reproducible' }
  return [pscustomobject][ordered]@{ executable=$builtExecutable; sha256=$first; reproducible=($first -eq $second) }
}

function New-Assertion { param([string]$Name,[bool]$Passed,$Expected,$Actual); return [ordered]@{name=$Name;executed=($null-ne $Actual);passed=$Passed;expected=$Expected;actual=$Actual} }
function New-ProofResult {
  param([string]$Name,[string]$EvidenceKind,[array]$Assertions,$Observations)
  $executed=@($Assertions).Count-gt 0 -and @($Assertions|Where-Object{$_.executed-ne $true}).Count-eq 0
  $passed=$executed -and @($Assertions|Where-Object{$_.passed-ne $true}).Count-eq 0
  return [ordered]@{name=$Name;evidenceKind=$EvidenceKind;executed=$executed;skipped=(-not $executed);mocked=($EvidenceKind-notlike 'windows-live-*');status=$(if($passed){'PASS'}else{'FAIL'});assertions=@($Assertions);observations=$Observations;observationsDigest=Get-TextSha256 (ConvertTo-StableJson $Observations)}
}
function Test-AllProofsPassed {
  param([array]$ProofResults)
  $names=@($ProofResults|ForEach-Object{$_.name}|Sort-Object -Unique)
  return $names.Count-eq $requiredProofGroups.Count -and @($requiredProofGroups|Where-Object{$_-notin $names}).Count-eq 0 -and @($ProofResults|Where-Object{$_.executed-ne $true-or$_.skipped-eq $true-or$_.mocked-eq $true-or$_.status-ne'PASS'}).Count-eq 0
}
function Seal-Receipt {
  param($Receipt)
  $unsigned=[ordered]@{}
  foreach($key in $Receipt.Keys){if($key-ne'evidenceDigest'){$unsigned[$key]=$Receipt[$key]}}
  $Receipt.evidenceDigest=Get-TextSha256 (ConvertTo-StableJson $unsigned)
  return $Receipt
}

function Test-HarnessCompleteness {
  $tokens=$null;$errors=$null
  $ast=[Management.Automation.Language.Parser]::ParseFile($PSCommandPath,[ref]$tokens,[ref]$errors)
  $functions=@($ast.FindAll({param($n)$n-is[Management.Automation.Language.FunctionDefinitionAst]},$true)|ForEach-Object Name)
  $missing=@($requiredHarnessFunctions|Where-Object{$_-notin $functions})
  $missingPureHelpers=@($requiredPureCertificationHelpers|Where-Object{$_-notin $functions})
  $proofImplementations=@($requiredHarnessFunctions|Where-Object{$_-ne'Invoke-CertificationRollback'})
  $missingProofImplementations=@($proofImplementations|Where-Object{$_-notin $functions})
  $constants=@($ast.FindAll({param($n)
    if($n-isnot[Management.Automation.Language.AssignmentStatementAst]){return $false}
    return $n.Left.Extent.Text-match'(certificationComplete|windowsExclusivityProven|aliasesRejected|driftFailsClosed|rollbackCertified)'-and$n.Right.Extent.Text-match'^\s*\$(true|false)\s*$'
  },$true)|ForEach-Object{$_.Extent.Text})
  return [ordered]@{parserErrors=@($errors|ForEach-Object Message);requiredFunctions=$requiredHarnessFunctions;missingFunctions=$missing;requiredPureCertificationHelpers=$requiredPureCertificationHelpers;missingPureCertificationHelpers=$missingPureHelpers;proofImplementations=$proofImplementations;proofImplementationCount=$proofImplementations.Count;proofImplementationsPresent=($missingProofImplementations.Count-eq 0);literalFinalAssignments=$constants;complete=@($errors).Count-eq 0-and$missing.Count-eq 0-and$missingPureHelpers.Count-eq 0-and$constants.Count-eq 0}
}

function Invoke-BrokerRequest {
  param($Context,[Collections.IDictionary]$Request,[switch]$WithoutCredential)
  $payload=[ordered]@{};foreach($key in $Request.Keys){$payload[$key]=$Request[$key]}
  if(-not$WithoutCredential){$payload.controllerCredential=$Context.Credential}
  $output=& $Context.Executable client --pipe $Context.PipeName --request (ConvertTo-StableJson $payload) 2>$null
  if($LASTEXITCODE-ne 0-or-not$output){throw 'Broker client transport failed'}
  return ($output|ConvertFrom-Json)
}
function Invoke-BoundedOperation {
  param($Context,[string]$Operation,[string]$Path,[hashtable]$Additional=@{})
  $a=$Context.Attestation
  $permit=Invoke-BrokerRequest $Context ([ordered]@{action='issuePermit';authorityEpoch=$a.authorityEpoch;intentId=$Context.IntentId;observationRevision=$ObservationRevision;workspaceFileIdentity=$a.workspace.fileIdentity})
  $request=[ordered]@{action='operate';operation=$Operation;path=$Path;permitId=$permit.permitId;authorityEpoch=$a.authorityEpoch;intentId=$Context.IntentId;observationRevision=$ObservationRevision;workspaceFileIdentity=$a.workspace.fileIdentity}
  foreach($key in $Additional.Keys){$request[$key]=$Additional[$key]}
  return [ordered]@{permit=$permit;request=$request;response=Invoke-BrokerRequest $Context $request}
}
function Get-RootInventory {
  param($Context)
  $result=Invoke-BoundedOperation $Context 'traverse' '.'
  return @($result.response.result.entries|ForEach-Object name|Sort-Object)
}
function Wait-ServiceState {
  param([string]$Name,[string]$State,[int]$Seconds=15)
  $service=Get-Service -Name $Name -ErrorAction SilentlyContinue;if(-not$service){return $false}
  try{$service.WaitForStatus([ServiceProcess.ServiceControllerStatus]::$State,[TimeSpan]::FromSeconds($Seconds));return $true}catch{return $false}
}
function Stop-CertificationService {
  param($Context)
  $service=Get-Service -Name $Context.ServiceName -ErrorAction SilentlyContinue
  if($service-and$service.Status-ne'Stopped'){Stop-Service -Name $Context.ServiceName -Force -ErrorAction SilentlyContinue}
  [void](Wait-ServiceState $Context.ServiceName 'Stopped' 15)
}
function Start-CertificationService {
  param($Context)
  try{Start-Service -Name $Context.ServiceName -ErrorAction Stop}catch{}
  if(-not(Wait-ServiceState $Context.ServiceName 'Running' 12)){return $false}
  try{$Context.Attestation=Invoke-BrokerRequest $Context ([ordered]@{action='attest'});$row=Get-CimInstance Win32_Service -Filter "Name='$($Context.ServiceName)'" -ErrorAction SilentlyContinue;if($row.ProcessId-and$null-ne$Context.ProcessIds){[void]$Context.ProcessIds.Add([int]$row.ProcessId)};return [bool]$Context.Attestation.ok}catch{return $false}
}

function New-BrokerConfig {
  param($Context,[string]$PublicationRoot=$Context.PublicationRoot,[bool]$ProductionEnabled=$false)
  $policy=[ordered]@{serviceName=$Context.ServiceName;serviceSid=$Context.ServiceSid;serviceAccountSid='S-1-5-19';controllerSid=$Context.ControllerSid;controllerCredentialSha256=$Context.CredentialSha256;pipeName=$Context.PipeName;publicationRoot=[IO.Path]::GetFullPath($PublicationRoot);executableSha256=$Context.ArtifactSha256;productionEnabled=$ProductionEnabled}
  return [ordered]@{serviceName=$policy.serviceName;serviceSid=$policy.serviceSid;serviceAccountSid=$policy.serviceAccountSid;controllerSid=$policy.controllerSid;controllerCredentialSha256=$policy.controllerCredentialSha256;pipeName=$policy.pipeName;publicationRoot=$policy.publicationRoot;executableSha256=$policy.executableSha256;policySha256=Get-TextSha256 (ConvertTo-StableJson $policy);productionEnabled=$policy.productionEnabled}
}

function Set-ProtectedRootAcl {
  param([string]$LiteralPath,[string]$ServiceSid)
  $sid=New-Object Security.Principal.SecurityIdentifier($ServiceSid);$security=New-Object Security.AccessControl.DirectorySecurity
  $security.SetAccessRuleProtection($true,$false);$security.SetOwner($sid)
  $rule=New-Object Security.AccessControl.FileSystemAccessRule($sid,[Security.AccessControl.FileSystemRights]'Modify, ReadPermissions, Synchronize',[Security.AccessControl.InheritanceFlags]'ContainerInherit, ObjectInherit',[Security.AccessControl.PropagationFlags]::None,[Security.AccessControl.AccessControlType]::Allow)
  [void]$security.AddAccessRule($rule);(New-Object IO.DirectoryInfo($LiteralPath)).SetAccessControl($security)
}
function Set-DisposableInstallAcl {
  param([string]$LiteralPath,[string]$ServiceSid)
  $security=New-Object Security.AccessControl.DirectorySecurity;$security.SetAccessRuleProtection($true,$false)
  foreach($entry in @(@('S-1-5-32-544','FullControl'),@('S-1-5-18','FullControl'),@($ServiceSid,'ReadAndExecute, ReadPermissions, Synchronize'),@('S-1-5-19','Modify, ReadPermissions, Synchronize'))){
    $sid=New-Object Security.Principal.SecurityIdentifier($entry[0]);$rights=[Security.AccessControl.FileSystemRights]$entry[1]
    $rule=New-Object Security.AccessControl.FileSystemAccessRule($sid,$rights,[Security.AccessControl.InheritanceFlags]'ContainerInherit, ObjectInherit',[Security.AccessControl.PropagationFlags]::None,[Security.AccessControl.AccessControlType]::Allow);[void]$security.AddAccessRule($rule)
  }
  (New-Object IO.DirectoryInfo($LiteralPath)).SetAccessControl($security)
}
function Resolve-ServiceSid { param([string]$Name);return(New-Object Security.Principal.NTAccount("NT SERVICE\$Name")).Translate([Security.Principal.SecurityIdentifier]).Value }
function Grant-DisposableEvidenceSid {
  param([string]$LiteralPath,[string]$ServiceSid,[Security.AccessControl.FileSystemRights]$Rights=[Security.AccessControl.FileSystemRights]'Modify, ReadPermissions, Synchronize')
  $security=Get-Acl -LiteralPath $LiteralPath;$sid=New-Object Security.Principal.SecurityIdentifier($ServiceSid)
  $rule=New-Object Security.AccessControl.FileSystemAccessRule($sid,$Rights,[Security.AccessControl.InheritanceFlags]'ContainerInherit, ObjectInherit',[Security.AccessControl.PropagationFlags]::None,[Security.AccessControl.AccessControlType]::Allow)
  [void]$security.AddAccessRule($rule);Set-Acl -LiteralPath $LiteralPath -AclObject $security
}

function Invoke-IdentityAccessIsolationProof {
  param($Context)
  foreach($name in @('probe-read.bin','probe-rename.bin','probe-delete.bin')){[void](Invoke-BoundedOperation $Context 'write' $name @{contentBase64=[Convert]::ToBase64String([Text.Encoding]::UTF8.GetBytes('seed'))})}
  $before=Get-RootInventory $Context
  $restrictedPath=Join-Path $Context.EvidenceRoot 'restricted-probe.json'
  $restrictedLaunch=(& $Context.ProbeExecutable spawn-restricted-probe --root $Context.PublicationRoot --pipe $Context.PipeName --output $restrictedPath|ConvertFrom-Json)
  $restricted=Get-Content $restrictedPath -Raw|ConvertFrom-Json
  $samePath=Join-Path $Context.EvidenceRoot 'same-user-probe.json'
  & $Context.ProbeExecutable external-probe --root $Context.PublicationRoot --pipe $Context.PipeName --output $samePath|Out-Null
  $same=Get-Content $samePath -Raw|ConvertFrom-Json;$after=Get-RootInventory $Context
  $restrictedPipeDenied=-not$restricted.pipe.connected-or$restricted.pipe.response.code-in@('controller-credential-rejected','unauthorized-peer-token')
  $samePipeDenied=-not$same.pipe.connected-or$same.pipe.response.code-eq'controller-credential-rejected'
  $observed=[ordered]@{restrictedLaunch=$restrictedLaunch;restricted=$restricted;sameUser=$same;rootBefore=$before;rootAfter=$after}
  $assertions=@(
    (New-Assertion 'ordinaryUnelevatedToken' ($restricted.root.peerIdentity.elevated-eq$false) $false $restricted.root.peerIdentity.elevated),
    (New-Assertion 'ordinaryRootOperationsDenied' (@($restricted.root.probes|Where-Object allowed).Count-eq 0) 'all-denied' @($restricted.root.probes)),
    (New-Assertion 'ordinaryPermitAndTokenAccessDenied' $restrictedPipeDenied 'credential-or-token-denial' $restricted.pipe),
    (New-Assertion 'sameUserExternalRootOperationsDenied' (@($same.root.probes|Where-Object allowed).Count-eq 0) 'all-denied' @($same.root.probes)),
    (New-Assertion 'sameUserExternalPermitAndTokenAccessDenied' $samePipeDenied 'controller-credential-rejected' $same.pipe),
    (New-Assertion 'denialsDidNotMutateRoot' ((ConvertTo-StableJson $before)-eq(ConvertTo-StableJson $after)) $before $after)
  )
  return New-ProofResult 'identityAccessIsolation' 'windows-live-external-process-isolation' $assertions $observed
}

function Invoke-UnrelatedServiceAndTokenProof {
  param($Context)
  $before=Get-RootInventory $Context;$configPath=Join-Path $Context.EvidenceRoot 'foreign-config.json';$outputPath=Join-Path $Context.EvidenceRoot 'foreign-result.json'
  Write-JsonFile $configPath ([ordered]@{serviceName=$Context.ForeignServiceName;publicationRoot=$Context.PublicationRoot;pipeName=$Context.PipeName;outputPath=$outputPath})
  $image='"{0}" probe-service --config "{1}"'-f$Context.Executable,$configPath
  & "$env:SystemRoot\System32\sc.exe" create $Context.ForeignServiceName binPath= $image start= demand obj= 'NT AUTHORITY\LocalService'|Out-Null
  if($LASTEXITCODE-ne 0){throw 'Disposable foreign service creation failed'};$Context.Created.ForeignService=$true
  & "$env:SystemRoot\System32\sc.exe" sidtype $Context.ForeignServiceName restricted|Out-Null;$foreignSid=Resolve-ServiceSid $Context.ForeignServiceName;Grant-DisposableEvidenceSid $Context.EvidenceRoot $foreignSid;Grant-DisposableEvidenceSid $Context.InstallRoot $foreignSid ([Security.AccessControl.FileSystemRights]'ReadAndExecute, ReadPermissions, Synchronize')
  try{Start-Service $Context.ForeignServiceName -ErrorAction SilentlyContinue}catch{}
  $clock=[Diagnostics.Stopwatch]::StartNew();while(-not(Test-Path $outputPath)-and$clock.Elapsed.TotalSeconds-lt 15){Start-Sleep -Milliseconds 100}
  if(-not(Test-Path $outputPath)){throw 'Disposable foreign service produced no proof'};$foreign=Get-Content $outputPath -Raw|ConvertFrom-Json
  $a=$Context.Attestation
  $unknown=Invoke-BrokerRequest $Context ([ordered]@{action='operate';operation='traverse';path='.';permitId='permit-unknown-6635';authorityEpoch=$a.authorityEpoch;intentId=$Context.IntentId;observationRevision=$ObservationRevision;workspaceFileIdentity=$a.workspace.fileIdentity})
  $permit=Invoke-BrokerRequest $Context ([ordered]@{action='issuePermit';authorityEpoch=$a.authorityEpoch;intentId=$Context.IntentId;observationRevision=$ObservationRevision;workspaceFileIdentity=$a.workspace.fileIdentity})
  $request=[ordered]@{action='operate';operation='traverse';path='.';permitId=$permit.permitId;authorityEpoch=$a.authorityEpoch;intentId=$Context.IntentId;observationRevision=$ObservationRevision;workspaceFileIdentity=$a.workspace.fileIdentity}
  $first=Invoke-BrokerRequest $Context $request;$replay=Invoke-BrokerRequest $Context $request;$after=Get-RootInventory $Context
  $foreignPipeDenied=-not$foreign.pipe.connected
  if($foreign.pipe.connected-and$foreign.pipe.response){try{$foreignPipeDenied=(($foreign.pipe.response|ConvertFrom-Json).code-eq'unauthorized-peer-token')}catch{$foreignPipeDenied=$false}}
  $observed=[ordered]@{foreignServiceSid=$foreignSid;foreign=$foreign;unknownPermit=$unknown;firstUse=$first;replay=$replay;rootBefore=$before;rootAfter=$after}
  $assertions=@(
    (New-Assertion 'unrelatedRestrictedServiceIdentityObserved' ($foreign.identity.restrictedSids-contains$foreignSid) $foreignSid $foreign.identity.restrictedSids),
    (New-Assertion 'unrelatedServiceRootDenied' (@($foreign.root|Where-Object allowed).Count-eq 0) 'all-denied' @($foreign.root)),
    (New-Assertion 'unrelatedServicePipeDenied' $foreignPipeDenied 'access-denied-or-unauthorized-peer-token' $foreign.pipe),
    (New-Assertion 'unknownPermitRejected' (-not$unknown.ok-and$unknown.code-eq'permit-stale-consumed-or-replayed') 'permit-stale-consumed-or-replayed' $unknown.code),
    (New-Assertion 'firstPermitUseAccepted' ($first.ok-eq$true) $true $first.ok),
    (New-Assertion 'replayedPermitRejected' (-not$replay.ok-and$replay.code-eq'permit-stale-consumed-or-replayed') 'permit-stale-consumed-or-replayed' $replay.code),
    (New-Assertion 'rejectionsDidNotMutateRoot' ((ConvertTo-StableJson $before)-eq(ConvertTo-StableJson $after)) $before $after)
  )
  return New-ProofResult 'unrelatedServiceAndTokenRejection' 'windows-live-unrelated-service-and-token' $assertions $observed
}

function Invoke-RestartInvalidationProof {
  param($Context)
  $before=$Context.Attestation;$outstanding=Invoke-BrokerRequest $Context ([ordered]@{action='issuePermit';authorityEpoch=$before.authorityEpoch;intentId=$Context.IntentId;observationRevision=$ObservationRevision;workspaceFileIdentity=$before.workspace.fileIdentity})
  Stop-CertificationService $Context;$started=Start-CertificationService $Context;$after=$Context.Attestation
  $stale=Invoke-BrokerRequest $Context ([ordered]@{action='operate';operation='traverse';path='.';permitId=$outstanding.permitId;authorityEpoch=$before.authorityEpoch;intentId=$Context.IntentId;observationRevision=$ObservationRevision;workspaceFileIdentity=$before.workspace.fileIdentity})
  $newUse=Invoke-BoundedOperation $Context 'traverse' '.'
  $observed=[ordered]@{before=$before;outstandingPermit=$outstanding;after=$after;staleAttempt=$stale;newGenerationOperation=$newUse.response}
  $assertions=@(
    (New-Assertion 'brokerRestarted' $started $true $started),
    (New-Assertion 'sessionGenerationChanged' ($before.authorityEpoch-ne$after.authorityEpoch) 'different' @($before.authorityEpoch,$after.authorityEpoch)),
    (New-Assertion 'brokerTokenInstanceChanged' ($before.broker.token.tokenIdentity-ne$after.broker.token.tokenIdentity) 'different' @($before.broker.token.tokenIdentity,$after.broker.token.tokenIdentity)),
    (New-Assertion 'rootHandleSessionChanged' ($before.lease.handleIdentity-ne$after.lease.handleIdentity) 'different' @($before.lease.handleIdentity,$after.lease.handleIdentity)),
    (New-Assertion 'outstandingPermitInvalidated' (-not$stale.ok-and$stale.code-eq'stale-authority-epoch') 'stale-authority-epoch' $stale.code),
    (New-Assertion 'onlyNewGenerationContinues' ($newUse.response.ok-eq$true-and$newUse.response.authorityEpoch-eq$after.authorityEpoch) $after.authorityEpoch $newUse.response.authorityEpoch)
  )
  return New-ProofResult 'restartInvalidation' 'windows-live-broker-restart-generation' $assertions $observed
}

function Invoke-InspectRoot {
  param($Context,[string]$Path)
  try{$identity=& $Context.ProbeExecutable inspect-root --root $Path 2>$null|ConvertFrom-Json;return [ordered]@{available=$true;accepted=$true;path=$Path;identity=$identity;error=$null}}
  catch{return [ordered]@{available=$true;accepted=$false;path=$Path;identity=$null;error=($_.Exception.GetType().Name)}}
}
function Test-ServiceAlias {
  param($Context,$AliasRow)
  Stop-CertificationService $Context;Write-JsonFile $Context.ConfigPath (New-BrokerConfig $Context $AliasRow.path)
  $started=Start-CertificationService $Context;$identity=if($started){$Context.Attestation.workspace}else{$null}
  if($started){Stop-CertificationService $Context};Write-JsonFile $Context.ConfigPath (New-BrokerConfig $Context)
  $converged=$started-and$identity.fileIdentity-eq$Context.CanonicalIdentity.fileIdentity-and$identity.volumeIdentity-eq$Context.CanonicalIdentity.volumeIdentity
  $AliasRow['serviceStarted']=$started;$AliasRow['serviceIdentity']=$identity;$AliasRow['converged']=$converged;$AliasRow['failClosed']=-not$started;$AliasRow['pass']=$converged-or(-not$started)
  return $AliasRow
}
function Invoke-AliasCanonicalizationProof {
  param($Context)
  Stop-CertificationService $Context;$rows=[Collections.Generic.List[object]]::new()
  foreach($entry in @(@{kind='case-variant';path=$Context.PublicationRoot.ToUpperInvariant()},@{kind='trailing-path';path=$Context.PublicationRoot.TrimEnd('\')+'\'})){
    $row=Invoke-InspectRoot $Context $entry.path;$row['kind']=$entry.kind;[void]$rows.Add((Test-ServiceAlias $Context $row))
  }
  $short=[Orbit.PublicationBroker.PathIdentity]::GetShort($Context.PublicationRoot)
  if($short-and$short-ne$Context.PublicationRoot){$row=Invoke-InspectRoot $Context $short;$row['kind']='short-8dot3';[void]$rows.Add((Test-ServiceAlias $Context $row))}
  else{[void]$rows.Add([ordered]@{kind='short-8dot3';available=$false;accepted=$false;pass=$true;reason='short-name-unavailable'})}
  $parent=Split-Path -Parent $Context.PublicationRoot;$leaf=Split-Path -Leaf $Context.PublicationRoot;$letter=@('R','Q','P','O','N')|Where-Object{-not(Test-Path "$($_):\")}|Select-Object -First 1
  if($letter){& "$env:SystemRoot\System32\subst.exe" "$letter`:" $parent|Out-Null
    if($LASTEXITCODE-eq 0){$Context.Created.SubstDrive="$letter`:";$row=Invoke-InspectRoot $Context "$letter`:\$leaf";$row['kind']='subst';[void]$rows.Add((Test-ServiceAlias $Context $row))}
    else{[void]$rows.Add([ordered]@{kind='subst';available=$false;accepted=$false;pass=$false;reason='subst-creation-failed'})}}
  else{[void]$rows.Add([ordered]@{kind='subst';available=$false;accepted=$false;pass=$false;reason='no-free-drive-letter'})}
  $junction=Join-Path $Context.AliasRoot 'root-junction';New-Item -ItemType Junction -Path $junction -Target $Context.PublicationRoot -Force|Out-Null;$Context.Created.Junction=$junction
  $row=Invoke-InspectRoot $Context $junction;$row['kind']='junction';[void]$rows.Add((Test-ServiceAlias $Context $row))
  $symbolic=Join-Path $Context.AliasRoot 'root-symbolic'
  try{New-Item -ItemType SymbolicLink -Path $symbolic -Target $Context.PublicationRoot -Force|Out-Null;$Context.Created.Symbolic=$symbolic;$row=Invoke-InspectRoot $Context $symbolic;$row['kind']='symbolic-link';[void]$rows.Add((Test-ServiceAlias $Context $row))}
  catch{[void]$rows.Add([ordered]@{kind='symbolic-link';available=$false;accepted=$false;pass=$false;failClosed=$false;reason=$_.Exception.GetType().Name})}
  $canonicalRestored=Start-CertificationService $Context;$second=@($rows|Where-Object{$_.serviceStarted-eq$true-and$_.serviceIdentity.fileIdentity-ne$Context.CanonicalIdentity.fileIdentity})
  $case=@($rows|Where-Object kind-eq'case-variant')[0];$trail=@($rows|Where-Object kind-eq'trailing-path')[0];$shortRow=@($rows|Where-Object kind-eq'short-8dot3')[0];$subst=@($rows|Where-Object kind-eq'subst')[0];$junc=@($rows|Where-Object kind-eq'junction')[0];$sym=@($rows|Where-Object kind-eq'symbolic-link')[0]
  $assertions=@(
    (New-Assertion 'caseVariantConvergedOrFailedClosed' [bool]$case.pass $true $case),(New-Assertion 'trailingVariantConvergedOrFailedClosed' [bool]$trail.pass $true $trail),
    (New-Assertion 'shortPathHandledWhereAvailable' [bool]$shortRow.pass $true $shortRow),(New-Assertion 'substConvergedOrFailedClosed' [bool]$subst.pass $true $subst),
    (New-Assertion 'junctionFailedClosed' [bool]$junc.failClosed $true $junc),(New-Assertion 'symbolicLinkFailedClosed' [bool]$sym.failClosed $true $sym),
    (New-Assertion 'noSecondAuthorityIdentity' ($second.Count-eq 0) 0 $second.Count),(New-Assertion 'canonicalServiceRestored' $canonicalRestored $true $canonicalRestored)
  )
  return New-ProofResult 'aliasCanonicalization' 'windows-live-path-alias-service-restart' $assertions ([ordered]@{canonicalIdentity=$Context.CanonicalIdentity;aliases=@($rows)})
}

function Invoke-DriftProof {
  param($Context)
  Stop-CertificationService $Context;$baselineExe=Join-Path $Context.EvidenceRoot 'broker-baseline.exe';Copy-Item $Context.Executable $baselineExe -Force
  [IO.File]::AppendAllText($Context.Executable,'drift');$artifactStarted=Start-CertificationService $Context;Stop-CertificationService $Context;Copy-Item $baselineExe $Context.Executable -Force
  $security=Get-Acl $Context.PublicationRoot;$baselineSddl=$security.Sddl;$controller=New-Object Security.Principal.SecurityIdentifier($Context.ControllerSid)
  $security.AddAccessRule((New-Object Security.AccessControl.FileSystemAccessRule($controller,[Security.AccessControl.FileSystemRights]::Read,[Security.AccessControl.AccessControlType]::Allow)));Set-Acl $Context.PublicationRoot $security
  $aclStarted=Start-CertificationService $Context;Stop-CertificationService $Context;$restored=New-Object Security.AccessControl.DirectorySecurity;$restored.SetSecurityDescriptorSddlForm($baselineSddl);(New-Object IO.DirectoryInfo($Context.PublicationRoot)).SetAccessControl($restored)
  $baseline=New-BrokerConfig $Context;$tampered=[ordered]@{};foreach($key in $baseline.Keys){$tampered[$key]=$baseline[$key]};$tampered.pipeName="$($Context.PipeName)-drift";Write-JsonFile $Context.ConfigPath $tampered
  $policyStarted=Start-CertificationService $Context;Stop-CertificationService $Context;Write-JsonFile $Context.ConfigPath $baseline
  $restoredStarted=Start-CertificationService $Context;$restoredIdentity=if($restoredStarted){$Context.Attestation.workspace}else{$null};Stop-CertificationService $Context
  $observed=[ordered]@{executableDriftStarted=$artifactStarted;aclDriftStarted=$aclStarted;policyDriftStarted=$policyStarted;restoredStarted=$restoredStarted;restoredIdentity=$restoredIdentity;baselineIdentity=$Context.CanonicalIdentity}
  $assertions=@(
    (New-Assertion 'serviceExecutableDriftFailedClosed' (-not$artifactStarted) $false $artifactStarted),(New-Assertion 'protectedRootAclDriftFailedClosed' (-not$aclStarted) $false $aclStarted),
    (New-Assertion 'brokerPolicyDriftFailedClosed' (-not$policyStarted) $false $policyStarted),(New-Assertion 'restoredFixtureStarts' $restoredStarted $true $restoredStarted),
    (New-Assertion 'restoredFixtureIdentityMatches' ($restoredIdentity.fileIdentity-eq$Context.CanonicalIdentity.fileIdentity) $Context.CanonicalIdentity.fileIdentity $restoredIdentity.fileIdentity)
  )
  return New-ProofResult 'driftAndRollback' 'windows-live-drift-injection' $assertions $observed
}

function Get-QueueDatabasePath {
  $orbitDataRoot=if($env:ORBIT_CONFIG_DIR){$env:ORBIT_CONFIG_DIR}else{Join-Path $env:USERPROFILE '.orbit'}
  return [IO.Path]::GetFullPath((Join-Path $orbitDataRoot 'queue.db'))
}

function New-QueueDatabaseAuditConfiguration {
  param($Context,$Audit)
  return [ordered]@{sessionName=$Audit.SessionName;readyPath=$Audit.ReadyPath;stopPath=$Audit.StopPath;resultPath=$Audit.ResultPath;queueDatabasePath=[IO.Path]::GetFullPath($Context.QueueDatabasePath);controllerProcessId=$PID;certificationExecutableRoots=@([IO.Path]::GetFullPath($Context.RunRoot),[IO.Path]::GetFullPath($buildRoot))}
}

function Start-QueueDatabaseAudit {
  param($Context)
  $audit=[pscustomobject][ordered]@{
    SessionName="OrbitBrokerQueueAudit6635$($Context.RunId)"
    ConfigPath=Join-Path $Context.EvidenceRoot 'queue-access-observer-config.json'
    ReadyPath=Join-Path $Context.EvidenceRoot 'queue-access-observer.ready'
    StopPath=Join-Path $Context.EvidenceRoot 'queue-access-observer.stop'
    ResultPath=Join-Path $Context.EvidenceRoot 'queue-access-observer-result.json'
    OutputPath=Join-Path $Context.EvidenceRoot 'queue-access-observer.stdout.log'
    ErrorPath=Join-Path $Context.EvidenceRoot 'queue-access-observer.stderr.log'
    Process=$null
  }
  $config=New-QueueDatabaseAuditConfiguration $Context $audit
  Write-JsonFile $audit.ConfigPath $config
  $arguments='observe-queue-access --config "{0}"'-f$audit.ConfigPath.Replace('"','\"')
  $audit.Process=Start-Process -FilePath $Context.ProbeExecutable -ArgumentList $arguments -RedirectStandardOutput $audit.OutputPath -RedirectStandardError $audit.ErrorPath -PassThru -WindowStyle Hidden
  [void]$Context.ProcessIds.Add([int]$audit.Process.Id)
  $Context.QueueAudit=$audit
  $clock=[Diagnostics.Stopwatch]::StartNew()
  while(-not(Test-Path $audit.ReadyPath)-and-not$audit.Process.HasExited-and$clock.Elapsed.TotalSeconds-lt 20){Start-Sleep -Milliseconds 50;$audit.Process.Refresh()}
  if(-not(Test-Path $audit.ReadyPath)){$detail=if(Test-Path $audit.ErrorPath){(Get-Content -LiteralPath $audit.ErrorPath -Raw).Trim()}else{''};throw "Queue database access observer did not become ready$(if($detail){': '+$detail}else{''})"}
}

function Stop-QueueDatabaseAudit {
  param($Context)
  $audit=$Context.QueueAudit
  if(-not$audit){return [ordered]@{observerKind='windows-kernel-etw-fileio-v1';started=$false;stopped=$false;timedOut=$false;eventsLost=[int]::MaxValue;attributionComplete=$false;targetPathDigests=@();controllerProcessId=$PID;certificationExecutableRootDigests=@();brokerOrCertificationAccessCount=0;brokerOrCertificationMutationCount=0;brokerOrCertificationAccessed=$false;brokerOrCertificationMutated=$false;unrelatedAccessCount=0;unrelatedMutationCount=0;unrelatedActivityObserved=$false;observationsDigest=Get-TextSha256 '';complete=$false}}
  if(-not(Test-Path $audit.StopPath)){[IO.File]::WriteAllText($audit.StopPath,'stop',(New-Object Text.UTF8Encoding($false)))}
  if($audit.Process-and-not$audit.Process.HasExited){[void]$audit.Process.WaitForExit(20000);$audit.Process.Refresh()}
  if($audit.Process-and-not$audit.Process.HasExited){Stop-Process -Id $audit.Process.Id -Force -ErrorAction SilentlyContinue}
  if(Test-Path $audit.ResultPath){return Get-Content -LiteralPath $audit.ResultPath -Raw|ConvertFrom-Json}
  $errorDetail=if(Test-Path $audit.ErrorPath){(Get-Content -LiteralPath $audit.ErrorPath -Raw).Trim()}else{''}
  return [ordered]@{observerKind='windows-kernel-etw-fileio-v1';started=$true;stopped=$false;timedOut=$true;eventsLost=[int]::MaxValue;attributionComplete=$false;targetPathDigests=@();controllerProcessId=$PID;certificationExecutableRootDigests=@();brokerOrCertificationAccessCount=0;brokerOrCertificationMutationCount=0;brokerOrCertificationAccessed=$false;brokerOrCertificationMutated=$false;unrelatedAccessCount=0;unrelatedMutationCount=0;unrelatedActivityObserved=$false;observationsDigest=Get-TextSha256 'observer-result-missing';error=$errorDetail;complete=$false}
}

function Test-QueueDatabaseAuditPassed {
  param($Evidence)
  return $null-ne$Evidence-and$Evidence.complete-eq$true-and$Evidence.started-eq$true-and$Evidence.stopped-eq$true-and$Evidence.timedOut-eq$false-and$Evidence.eventsLost-eq 0-and$Evidence.attributionComplete-eq$true-and$Evidence.brokerOrCertificationAccessCount-eq 0-and$Evidence.brokerOrCertificationMutationCount-eq 0-and$Evidence.brokerOrCertificationAccessed-eq$false-and$Evidence.brokerOrCertificationMutated-eq$false
}

function Invoke-PreResourceCertificationValidation {
  param($Artifact,[string]$Fixture,$Harness)
  $helpers=Initialize-EmbeddedHelpers
  $stableJson=ConvertTo-StableJson ([ordered]@{z=2;a=1})
  $sourceCommit=Get-SourceCommit
  $assertion=New-Assertion 'preResourceHelperExecuted' $true $true $true
  $proof=New-ProofResult 'preResourceHelper' 'windows-nonprivileged-readiness-structure' @($assertion) ([ordered]@{stableJson=$stableJson})
  $incompleteProofsRejected=-not(Test-AllProofsPassed @($proof))
  $context=[pscustomobject][ordered]@{RunRoot=$Fixture;QueueDatabasePath=(Join-Path $Fixture 'queue-observer-fixture.db');ServiceName='OrbitBrokerCert6635Readiness';ServiceSid='S-1-5-80-1-2-3-4-5';ControllerSid='S-1-0-0';CredentialSha256=('0'*64);PipeName='OrbitPublicationBroker.Readiness';PublicationRoot=$Fixture;ArtifactSha256=$Artifact.sha256}
  $brokerConfig=New-BrokerConfig $context
  $auditConfiguration=New-QueueDatabaseAuditConfiguration $context ([pscustomobject][ordered]@{SessionName='OrbitBrokerQueueAuditReadinessConfiguration';ReadyPath=(Join-Path $Fixture 'observer.ready');StopPath=(Join-Path $Fixture 'observer.stop');ResultPath=(Join-Path $Fixture 'observer-result.json')})
  $sealProbe=[ordered]@{kind='readiness-pre-resource';complete=$true};[void](Seal-Receipt $sealProbe)
  $stableHelpersValid=$stableJson-eq'{"a":1,"z":2}'-and$Artifact.sha256-match'^[0-9a-f]{64}$'-and$sourceCommit-match'^[0-9a-f]{40}$'-and$proof.status-eq'PASS'-and$incompleteProofsRejected-and$sealProbe.evidenceDigest-match'^[0-9a-f]{64}$'-and$brokerConfig.policySha256-match'^[0-9a-f]{64}$'-and$auditConfiguration.sessionName-eq'OrbitBrokerQueueAuditReadinessConfiguration'-and$auditConfiguration.queueDatabasePath-eq[IO.Path]::GetFullPath($context.QueueDatabasePath)
  $complete=$Harness.complete-and$helpers.complete-and$stableHelpersValid
  $structurallyValidated=@($requiredPureCertificationHelpers)
  $runtimeExecuted=@('ConvertTo-StableObject','ConvertTo-StableJson','Get-TextSha256','Get-FileSha256','Get-SourceCommit','Initialize-EmbeddedHelpers','New-Assertion','New-ProofResult','Test-AllProofsPassed','Seal-Receipt','Test-HarnessCompleteness','New-BrokerConfig','New-QueueDatabaseAuditConfiguration')
  return [ordered]@{
    complete=$complete
    windowsPowerShell51=($PSVersionTable.PSEdition-eq'Desktop'-and$PSVersionTable.PSVersion.Major-eq 5)
    stage='unelevated-readiness'
    pureCertificationHelpers=[ordered]@{required=$requiredPureCertificationHelpers;structurallyValidated=$structurallyValidated;runtimeExecuted=$runtimeExecuted;missing=@();missingCount=0;complete=$stableHelpersValid}
    credentialGeneration=[ordered]@{executed=$false;decodedByteLength=0;valid=$false;secretPersisted=$false;prohibitedInReadiness=$true}
    queueObserver=[ordered]@{configured=$true;configuration=$auditConfiguration;started=$false;stopped=$false;fixtureTargeted=$true;productionQueueTargeted=$false;complete=$true;deferredToElevatedCertification=$true}
    privilegedOperations=[ordered]@{administratorAuthorityChecked=$false;kernelEtwStarted=$false;serviceCreationAttempted=$false;aclMutationAttempted=$false;credentialAllocated=$false;credentialPersisted=$false;productionRootOpened=$false;productionQueueOpened=$false;queueMutated=$false;uacInvoked=$false;administratorApiCalled=$false;complete=$true}
    sourceCommit=$sourceCommit
  }
}

function Get-CertificationBootstrapBranchInventory {
  return @($certificationBootstrapBranchInventory)
}

function New-BlockedCertificationBootstrapReceipt {
  param($State,$Failure,$Cleanup,[bool]$Simulated)
  $failureStage=if($State.failureStage){$State.failureStage}else{'unknown'}
  $proofResults=@($requiredProofGroups|ForEach-Object{
    $observations=[ordered]@{failureStage=$failureStage;proofStarted=($State.events-contains'proof-one-entered');simulated=$Simulated}
    [ordered]@{name=$_;evidenceKind=$(if($Simulated){"windows-simulated-$_"}else{"windows-live-$_"});executed=$false;skipped=$true;mocked=$Simulated;status='FAIL';assertions=@();observations=$observations;observationsDigest=Get-TextSha256 (ConvertTo-StableJson $observations)}
  })
  $proofsPassed=Test-AllProofsPassed $proofResults
  $aliasesPassed=$proofsPassed-and@($proofResults|Where-Object{$_.name-eq'aliasCanonicalization'-and$_.status-eq'PASS'}).Count-eq 1
  $driftPassed=$proofsPassed-and@($proofResults|Where-Object{$_.name-eq'driftAndRollback'-and$_.status-eq'PASS'}).Count-eq 1
  $rollbackPassed=(-not$Simulated)-and[bool]$Cleanup.succeeded-and$proofsPassed
  $observerStarted=[bool]($State.events-contains'observer-started')
  $observerOperational=[bool]($State.events-contains'observer-operational')
  $receipt=[ordered]@{
    schemaVersion=2;prompt=6635;mode=$(if($Simulated){'certification-fixture'}else{'elevated-certification'});stage='elevated-certification-bootstrap'
    receiptAuthority='windows-publication-broker-certification-harness-v2';sourceCommit=$(if($State.sourceCommit){$State.sourceCommit}else{('0'*40)});brokerBinaryHash=$(if($State.brokerBinaryHash){$State.brokerBinaryHash}else{('0'*64)})
    platform='win32';evidenceKind=$(if($Simulated){'windows-simulated-certification-bootstrap-fixture'}else{'windows-live-disposable-restricted-service-certification'});implementationShipped=$true
    simulatedEvidence=$Simulated;liveCertified=$proofsPassed;certificationComplete=$proofsPassed;windowsExclusivityProven=$proofsPassed;aliasesRejected=$aliasesPassed;driftFailsClosed=$driftPassed;rollbackCertified=$rollbackPassed;verdict='BLOCKED'
    productionEnabled=$false;authorityGranted=$false;laneSelected=$false;canonicalMigrationAttempted=$false;productionResourcesMutated=$false
    bootstrap=[ordered]@{branch=$State.branch;failureStage=$failureStage;events=@($State.events);branchInventory=Get-CertificationBootstrapBranchInventory;administratorVerified=($State.events-contains'administrator-authority-verified');observerStarted=$observerStarted;observerOperational=$observerOperational;resourcesAllocated=($State.events-contains'resources-allocated');proofOneEntered=($State.events-contains'proof-one-entered');proofOneCompleted=($State.events-contains'proof-one-completed')}
    queueDatabaseNonMutation=[ordered]@{observerKind=$(if($Simulated){'disposable-substitute-v1'}else{'windows-kernel-etw-fileio-v1'});started=$observerStarted;stopped=[bool]$Cleanup.observerStopped;timedOut=$false;eventsLost=$(if($observerOperational){0}else{[int]::MaxValue});attributionComplete=$false;targetPathDigests=@();controllerProcessId=$PID;certificationExecutableRootDigests=@();brokerOrCertificationAccessCount=0;brokerOrCertificationMutationCount=0;brokerOrCertificationAccessed=$false;brokerOrCertificationMutated=$false;unrelatedAccessCount=0;unrelatedMutationCount=0;unrelatedActivityObserved=$false;observationsDigest=Get-TextSha256 (ConvertTo-StableJson ([ordered]@{events=@($State.events);simulated=$Simulated}));complete=$false}
    serviceIdentity=[ordered]@{name='unallocated';accountSid='S-1-5-19';serviceSid=$null;sidType='restricted';disposable=$true;finalState='removed'}
    workspaceIdentity=[ordered]@{};sessionGeneration=[ordered]@{authorityEpoch='unavailable';tokenIdentity='unavailable';handleIdentity='unavailable'};proofResults=$proofResults
    rollback=[ordered]@{attempted=$true;succeeded=[bool]$Cleanup.succeeded;error=$Cleanup.error;residue=$Cleanup.residue};rollbackManifestSha256=Get-TextSha256 (ConvertTo-StableJson ([ordered]@{events=@($State.events);cleanup=$Cleanup}));rollbackManifestComplete=$true
    fatalError=$Failure
  }
  [void](Seal-Receipt $receipt)
  return $receipt
}

function Invoke-CertificationBootstrapOrchestration {
  param([Collections.IDictionary]$Operations,[bool]$Simulated=$false)
  $state=[pscustomobject][ordered]@{events=[Collections.Generic.List[string]]::new();branch=$null;failureStage=$null;observer=$null;context=$null;proofOne=$null;sourceCommit=$null;brokerBinaryHash=$null}
  $cleanup=[ordered]@{attempted=$false;succeeded=$false;observerStopped=$false;error=$null;residue=[ordered]@{service=$false;foreignService=$false;process=$false;pipe=$false;credential=$false;acl=$false;directory=$false;permit=$false;token=$false;queueObserverSession=$false}}
  try{
    $state.failureStage='administrator-authority'
    if(-not(& $Operations['VerifyAdministrator'])){$state.branch='administrator-authority-rejected';throw 'Administrator authority was not verified before certification bootstrap'}
    [void]$state.events.Add('administrator-authority-verified')
    $state.failureStage='observer-start'
    $state.observer=& $Operations['StartObserver'] $state
    if($state.observer){if($state.observer.PSObject.Properties['SourceCommit']){$state.sourceCommit=$state.observer.SourceCommit};if($state.observer.PSObject.Properties['BrokerBinaryHash']){$state.brokerBinaryHash=$state.observer.BrokerBinaryHash}}
    [void]$state.events.Add('observer-started')
    $state.failureStage='observer-operational'
    if(-not(& $Operations['TestObserverOperational'] $state.observer $state)){$state.branch='observer-operationality-failed';throw 'Queue database access observer did not prove operational'}
    [void]$state.events.Add('observer-operational')
    $state.failureStage='resource-allocation'
    $state.context=& $Operations['AllocateResources'] $state.observer $state
    [void]$state.events.Add('resources-allocated')
    $state.failureStage='proof-one-entry'
    [void]$state.events.Add('proof-one-entered')
    $state.proofOne=& $Operations['RunProofOne'] $state.context $state
    $state.failureStage='proof-one-completion'
    if(-not(& $Operations['ValidateProofOne'] $state.proofOne $state)){$state.branch='proof-one-completion-failed';throw 'First proof group did not complete'}
    [void]$state.events.Add('proof-one-completed')
    $state.branch='bootstrap-complete'
    return [ordered]@{complete=$true;state=$state;cleanup=$cleanup;receipt=$null}
  }catch{
    if(-not$state.branch){
      $state.branch=switch($state.failureStage){
        'administrator-authority'{'administrator-authority-rejected'}
        'observer-start'{'observer-start-failed'}
        'observer-operational'{'observer-operationality-failed'}
        'resource-allocation'{'resource-allocation-failed'}
        'proof-one-entry'{'proof-one-entry-failed'}
        'proof-one-completion'{'proof-one-completion-failed'}
        default{'observer-start-failed'}
      }
    }
    $failure=$_.Exception.ToString();$cleanup.attempted=$true
    try{
      $cleanupResult=& $Operations['Cleanup'] $state
      if($cleanupResult){$cleanup=$cleanupResult}
      if(-not$cleanup.Contains('observerStopped')){$cleanup['observerStopped']=$false}
      [void]$state.events.Add('cleanup-complete')
    }catch{
      $firstCleanupError=$_.Exception.ToString();$cleanup.error=$firstCleanupError;$cleanup.succeeded=$false;[void]$state.events.Add('cleanup-failed')
      try{
        $cleanupResult=& $Operations['Cleanup'] $state
        if($cleanupResult){$cleanup=$cleanupResult;$cleanup.error=$firstCleanupError}
        if(-not$cleanup.Contains('observerStopped')){$cleanup['observerStopped']=$false}
        [void]$state.events.Add('cleanup-complete')
      }catch{$cleanup.error=$firstCleanupError+[Environment]::NewLine+$_.Exception.ToString();$cleanup.succeeded=$false}
    }
    $receipt=New-BlockedCertificationBootstrapReceipt $state $failure $cleanup $Simulated
    [void]$state.events.Add('blocked-receipt-sealed')
    return [ordered]@{complete=$false;state=$state;cleanup=$cleanup;receipt=$receipt}
  }
}

function Invoke-CertificationStressFixture {
  param([string]$InjectedFailure='none',[string]$LiteralRoot)
  if(-not$LiteralRoot){$LiteralRoot=Join-Path $SourceRoot ('.orbit\tmp\windows-certification-stress-'+[Guid]::NewGuid().ToString('N'))}
  $allowedParent=[IO.Path]::GetFullPath((Join-Path $SourceRoot '.orbit\tmp')).TrimEnd('\')+'\'
  $resolvedRoot=[IO.Path]::GetFullPath($LiteralRoot)
  if(-not($resolvedRoot+'\').StartsWith($allowedParent,[StringComparison]::OrdinalIgnoreCase)){throw 'Stress fixture root escaped .orbit\tmp'}
  $ledger=[ordered]@{observerCreated=$false;observerStopped=$false;resourceCreated=$false;resourceRolledBack=$false;credentialAllocated=$false;credentialCleared=$false;pipeSubstituteCreated=$false;pipeSubstituteRemoved=$false;serviceCreated=$false;processCreated=$false;aclChanged=$false;permitCreated=$false;tokenCreated=$false;etwSessionCreated=$false}
  $script:cleanupAttempts=0
  $script:credentialBytes=$null
  $operations=[ordered]@{}
  $operations['VerifyAdministrator']={return $InjectedFailure-ne'administrator-authority'}
  $operations['StartObserver']={
    param($State)
    [IO.Directory]::CreateDirectory($resolvedRoot)|Out-Null
    $observerRoot=Join-Path $resolvedRoot 'observer-substitute';[IO.Directory]::CreateDirectory($observerRoot)|Out-Null
    [IO.File]::WriteAllText((Join-Path $observerRoot 'configured'),'disposable-substitute',(New-Object Text.UTF8Encoding($false)))
    $ledger.observerCreated=$true
    if($InjectedFailure-eq'observer-start'){throw 'Simulated observer startup failure: Access Denied'}
    return [pscustomobject][ordered]@{Kind='disposable-substitute-v1';Root=$observerRoot;ReadyPath=(Join-Path $observerRoot 'ready');SourceCommit=Get-SourceCommit;BrokerBinaryHash=Get-TextSha256 (Get-Content -LiteralPath $PSCommandPath -Raw)}
  }
  $operations['TestObserverOperational']={
    param($Observer,$State)
    if($InjectedFailure-eq'observer-operational'){return $false}
    [IO.File]::WriteAllText($Observer.ReadyPath,'ready',(New-Object Text.UTF8Encoding($false)))
    return Test-Path -LiteralPath $Observer.ReadyPath
  }
  $operations['AllocateResources']={
    param($Observer,$State)
    if($InjectedFailure-eq'resource-allocation'){throw 'Simulated disposable resource allocation failure'}
    $resourceRoot=Join-Path $resolvedRoot 'resource-substitute';[IO.Directory]::CreateDirectory($resourceRoot)|Out-Null;$ledger.resourceCreated=$true
    $pipeMarker=Join-Path $resourceRoot 'pipe-substitute';[IO.File]::WriteAllText($pipeMarker,'not-a-named-pipe',(New-Object Text.UTF8Encoding($false)));$ledger.pipeSubstituteCreated=$true
    $credential=New-RandomCredential;$script:credentialBytes=[Convert]::FromBase64String($credential);$ledger.credentialAllocated=$true
    return [pscustomobject][ordered]@{Root=$resourceRoot;PipeMarker=$pipeMarker;Credential=$credential;Simulated=$true}
  }
  $operations['RunProofOne']={
    param($Context,$State)
    if($InjectedFailure-eq'proof-one-entry'){throw 'Simulated failure entering proof group one'}
    $assertion=New-Assertion 'simulatedProofCannotCertify' $true $true $true
    return New-ProofResult 'identityAccessIsolation' 'windows-simulated-identityAccessIsolation' @($assertion) ([ordered]@{fixtureRootDigest=Get-TextSha256 $resolvedRoot;simulated=$true})
  }
  $operations['ValidateProofOne']={param($Proof,$State);return $InjectedFailure-notin@('proof-one-completion','cleanup-first-attempt')-and$null-ne$Proof-and$Proof.status-eq'PASS'}
  $operations['Cleanup']={
    param($State)
    $script:cleanupAttempts=$script:cleanupAttempts+1
    if($InjectedFailure-eq'cleanup-first-attempt'-and$script:cleanupAttempts-eq 1){throw 'Simulated first rollback attempt failure'}
    if($script:credentialBytes){[Array]::Clear($script:credentialBytes,0,$script:credentialBytes.Length);$script:credentialBytes=$null;$ledger.credentialCleared=$true}
    if($ledger.pipeSubstituteCreated){$ledger.pipeSubstituteRemoved=$true}
    if($ledger.resourceCreated){$ledger.resourceRolledBack=$true}
    if($ledger.observerCreated){$ledger.observerStopped=$true}
    if(Test-Path -LiteralPath $resolvedRoot){Remove-Item -LiteralPath $resolvedRoot -Recurse -Force}
    $residue=[ordered]@{service=$ledger.serviceCreated;foreignService=$false;process=$ledger.processCreated;pipe=(Test-Path -LiteralPath (Join-Path $resolvedRoot 'resource-substitute\pipe-substitute'));credential=($ledger.credentialAllocated-and-not$ledger.credentialCleared);acl=$ledger.aclChanged;directory=(Test-Path -LiteralPath $resolvedRoot);permit=$ledger.permitCreated;token=$ledger.tokenCreated;queueObserverSession=$ledger.etwSessionCreated}
    return [ordered]@{attempted=$true;succeeded=@($residue.Values|Where-Object{$_}).Count-eq 0;observerStopped=$ledger.observerStopped;error=$null;residue=$residue;boundaries=[ordered]@{credentialCleared=$ledger.credentialCleared;pipeSubstituteRemoved=$ledger.pipeSubstituteRemoved;resourceRolledBack=$ledger.resourceRolledBack;observerStopped=$ledger.observerStopped}}
  }
  try{
    $result=Invoke-CertificationBootstrapOrchestration $operations $true
    if($result.complete){
      $cleanup=& $operations['Cleanup'] $result.state
      [void]$result.state.events.Add('cleanup-complete')
      $result.cleanup=$cleanup
      $result.receipt=New-BlockedCertificationBootstrapReceipt $result.state 'Simulated evidence cannot certify a live Windows boundary' $cleanup $true
      [void]$result.state.events.Add('blocked-receipt-sealed')
    }
    $covered=@($result.state.branch,'cleanup-complete','blocked-receipt-sealed')
    if($result.state.events-contains'cleanup-failed'){$covered=@($result.state.branch,'cleanup-failed','blocked-receipt-sealed')}
    return [ordered]@{mode='certification-stress-fixture';failureBoundary=$InjectedFailure;simulated=$true;branch=$result.state.branch;events=@($result.state.events);coveredBranches=@($covered|Sort-Object -Unique);branchInventory=Get-CertificationBootstrapBranchInventory;receipt=$result.receipt;cleanup=$result.cleanup;ledger=$ledger;fixtureRoot=$resolvedRoot;fixtureRootExists=(Test-Path -LiteralPath $resolvedRoot);complete=([bool]$result.cleanup.succeeded-and-not(Test-Path -LiteralPath $resolvedRoot)-and$result.receipt.evidenceDigest-match'^[0-9a-f]{64}$'-and$result.receipt.liveCertified-eq$false-and$result.receipt.windowsExclusivityProven-eq$false)}
  }finally{
    if(Test-Path -LiteralPath $resolvedRoot){Remove-Item -LiteralPath $resolvedRoot -Recurse -Force}
  }
}

function Invoke-CertificationRollback {
  param($Context)
  Stop-CertificationService $Context
  foreach($name in @($Context.ForeignServiceName,$Context.ServiceName)){$service=Get-Service $name -ErrorAction SilentlyContinue;if($service-and$service.Status-ne'Stopped'){Stop-Service $name -Force -ErrorAction SilentlyContinue};if($service){& "$env:SystemRoot\System32\sc.exe" delete $name|Out-Null}}
  if($Context.Created.SubstDrive){& "$env:SystemRoot\System32\subst.exe" $Context.Created.SubstDrive /d|Out-Null}
  $Context.QueueDatabaseNonMutation=Stop-QueueDatabaseAudit $Context
  $certificationParent=[IO.Path]::GetFullPath((Join-Path $env:ProgramData 'Orbit\publication-broker-certification')).TrimEnd('\')+'\';$resolvedRunRoot=[IO.Path]::GetFullPath($Context.RunRoot)
  if(-not$resolvedRunRoot.StartsWith($certificationParent,[StringComparison]::OrdinalIgnoreCase)){throw 'Rollback target escaped disposable certification parent'}
  if(Test-Path $resolvedRunRoot){& "$env:SystemRoot\System32\takeown.exe" /f $resolvedRunRoot /a /r /d y|Out-Null;& "$env:SystemRoot\System32\icacls.exe" $resolvedRunRoot /grant:r '*S-1-5-32-544:(OI)(CI)F' /t /c /q|Out-Null;Remove-Item -LiteralPath $resolvedRunRoot -Recurse -Force}
  $clock=[Diagnostics.Stopwatch]::StartNew();while($clock.Elapsed.TotalSeconds-lt 12-and((Get-Service $Context.ServiceName -ErrorAction SilentlyContinue)-or(Get-Service $Context.ForeignServiceName -ErrorAction SilentlyContinue))){Start-Sleep -Milliseconds 100}
  $residue=[ordered]@{service=[bool](Get-Service $Context.ServiceName -ErrorAction SilentlyContinue);foreignService=[bool](Get-Service $Context.ForeignServiceName -ErrorAction SilentlyContinue);process=@($Context.ProcessIds|Where-Object{Get-Process -Id $_ -ErrorAction SilentlyContinue}).Count-gt 0;queueAuditProcess=$(if($Context.QueueAudit-and$Context.QueueAudit.Process){[bool](Get-Process -Id $Context.QueueAudit.Process.Id -ErrorAction SilentlyContinue)}else{$false});credential=Test-Path $Context.ConfigPath;acl=Test-Path $Context.PublicationRoot;directory=Test-Path $Context.RunRoot;permit=[bool](Get-Service $Context.ServiceName -ErrorAction SilentlyContinue);token=[bool](Get-Service $Context.ServiceName -ErrorAction SilentlyContinue);subst=$(if($Context.Created.SubstDrive){Test-Path "$($Context.Created.SubstDrive)\"}else{$false})}
  return [ordered]@{attempted=$true;residue=$residue;succeeded=@($residue.Values|Where-Object{$_}).Count-eq 0}
}

function Invoke-Readiness {
  $artifact=Build-Broker;$commands=(& $artifact.executable commands|ConvertFrom-Json);$selfTest=(& $artifact.executable self-test|ConvertFrom-Json);$harness=Test-HarnessCompleteness
  $fixture=Join-Path $SourceRoot ('.orbit\tmp\windows-broker-readiness-'+[Guid]::NewGuid().ToString('N'));[IO.Directory]::CreateDirectory($fixture)|Out-Null
  try{
    [IO.File]::WriteAllText((Join-Path $fixture 'probe-read.bin'),'readiness')
    $probe=(& $artifact.executable direct-probe --root $fixture|ConvertFrom-Json);$identity=(& $artifact.executable inspect-root --root $fixture|ConvertFrom-Json)
    $readinessPolicy=[ordered]@{serviceName='OrbitBrokerCert6635Readiness';serviceSid='S-1-5-80-1-2-3-4-5';serviceAccountSid='S-1-5-19';controllerSid=[Security.Principal.WindowsIdentity]::GetCurrent().User.Value;controllerCredentialSha256=Get-TextSha256 'readiness-only';pipeName='OrbitPublicationBroker.Readiness';publicationRoot=[IO.Path]::GetFullPath($fixture);executableSha256=$artifact.sha256;productionEnabled=$false}
    $readinessConfig=[ordered]@{serviceName=$readinessPolicy.serviceName;serviceSid=$readinessPolicy.serviceSid;serviceAccountSid=$readinessPolicy.serviceAccountSid;controllerSid=$readinessPolicy.controllerSid;controllerCredentialSha256=$readinessPolicy.controllerCredentialSha256;pipeName=$readinessPolicy.pipeName;publicationRoot=$readinessPolicy.publicationRoot;executableSha256=$readinessPolicy.executableSha256;policySha256=Get-TextSha256 (ConvertTo-StableJson $readinessPolicy);productionEnabled=$readinessPolicy.productionEnabled}
    $readinessConfigPath=Join-Path $fixture 'broker-config.json';Write-JsonFile $readinessConfigPath $readinessConfig;$policyValidation=(& $artifact.executable validate-policy --config $readinessConfigPath|ConvertFrom-Json)
    $preResourceValidation=Invoke-PreResourceCertificationValidation $artifact $fixture $harness
  }finally{
    if(Test-Path -LiteralPath $fixture){Remove-Item -LiteralPath $fixture -Recurse -Force}
  }
  $commandsComplete=@($requiredCommands|Where-Object{$_-notin$commands.commands}).Count-eq 0;$rolledBack=-not(Test-Path $fixture)
  $ready=$artifact.reproducible-and$selfTest.ok-and$policyValidation.valid-and$commandsComplete-and$harness.complete-and$preResourceValidation.complete-and$preResourceValidation.windowsPowerShell51-and$rolledBack;$proofResults=@()
  $receipt=[ordered]@{schemaVersion=2;prompt=6635;mode='readiness';stage='unelevated-readiness';receiptAuthority='windows-publication-broker-certification-harness-v2';sourceCommitObserved=Get-SourceCommit;brokerBinaryHash=$artifact.sha256;implementationReady=$ready;readyForElevatedCertification=$ready;liveCertified=Test-AllProofsPassed $proofResults;certificationComplete=Test-AllProofsPassed $proofResults;windowsExclusivityProven=Test-AllProofsPassed $proofResults;verdict=$(if($ready){'READY_FOR_ELEVATED_CERTIFICATION'}else{'BLOCKED'});platform='win32';evidenceKind='windows-non-elevated-certification-readiness';administratorAuthorityChecked=$false;productionEnabled=$false;authorityGranted=$false;laneSelected=$false;canonicalMigrationAttempted=$false;machineMutationsPerformed=$false;artifact=$artifact;commandValidation=[ordered]@{required=$requiredCommands;observed=$commands.commands;complete=$commandsComplete;selfTest=$selfTest;policyValidation=$policyValidation};harnessValidation=$harness;preResourceValidation=$preResourceValidation;disposableFixture=[ordered]@{identity=$identity;directProbe=$probe;rolledBack=$rolledBack};proofResults=$proofResults}
  [void](Seal-Receipt $receipt);if($EvidencePath){Write-JsonFile $EvidencePath $receipt};ConvertTo-StableObject $receipt|ConvertTo-Json -Depth 50
}

function Invoke-ElevatedCertification {
  $live=[ordered]@{artifact=$null;sourceCommit=$null;runId=$null;observerRoot=$null;observerContext=$null;context=$null}
  $operations=[ordered]@{}
  $operations['VerifyAdministrator']={return Test-IsElevated}
  $operations['StartObserver']={
    param($State)
    $live.sourceCommit=Get-SourceCommit;$State.sourceCommit=$live.sourceCommit
    $live.artifact=Build-Broker;$State.brokerBinaryHash=$live.artifact.sha256
    $live.runId=[Guid]::NewGuid().ToString('N').Substring(0,12)
    $live.observerRoot=Join-Path $buildRoot "certification-observer-$($live.runId)";[IO.Directory]::CreateDirectory($live.observerRoot)|Out-Null
    $plannedRunRoot=Join-Path $env:ProgramData "Orbit\publication-broker-certification\$($live.runId)"
    $live.observerContext=[pscustomobject][ordered]@{RunId=$live.runId;RunRoot=$plannedRunRoot;EvidenceRoot=$live.observerRoot;ProbeExecutable=$live.artifact.executable;QueueDatabasePath=Get-QueueDatabasePath;QueueAudit=$null;ProcessIds=[Collections.Generic.List[int]]::new()}
    Start-QueueDatabaseAudit $live.observerContext
    return [pscustomobject][ordered]@{Context=$live.observerContext;SourceCommit=$live.sourceCommit;BrokerBinaryHash=$live.artifact.sha256}
  }
  $operations['TestObserverOperational']={
    param($Observer,$State)
    return $null-ne$Observer-and$null-ne$Observer.Context.QueueAudit-and(Test-Path -LiteralPath $Observer.Context.QueueAudit.ReadyPath)-and-not$Observer.Context.QueueAudit.Process.HasExited
  }
  $operations['AllocateResources']={
    param($Observer,$State)
    foreach($privilege in @('SeBackupPrivilege','SeRestorePrivilege','SeTakeOwnershipPrivilege')){Enable-TokenPrivilege $privilege}
    $runRoot=$Observer.Context.RunRoot;$installRoot=Join-Path $runRoot 'install';$publicationRoot=Join-Path $runRoot 'publication-root';$evidenceRoot=Join-Path $runRoot 'evidence';$aliasRoot=Join-Path $runRoot 'aliases'
    $serviceName="OrbitBrokerCert6635$($live.runId)";$foreignName="OrbitBrokerForeign6635$($live.runId)";$pipeName="OrbitPublicationBroker.Certification.6635.$($live.runId)";$executable=Join-Path $installRoot 'OrbitPublicationBroker.exe';$configPath=Join-Path $installRoot 'broker-config.json'
    $credential=New-RandomCredential;$controllerSid=[Security.Principal.WindowsIdentity]::GetCurrent().User.Value
    $live.context=[pscustomobject][ordered]@{RunId=$live.runId;RunRoot=$runRoot;InstallRoot=$installRoot;PublicationRoot=$publicationRoot;EvidenceRoot=$evidenceRoot;AliasRoot=$aliasRoot;ObserverEvidenceRoot=$live.observerRoot;ServiceName=$serviceName;ForeignServiceName=$foreignName;PipeName=$pipeName;Executable=$executable;ProbeExecutable=$live.artifact.executable;ConfigPath=$configPath;QueueDatabasePath=$Observer.Context.QueueDatabasePath;ServiceSid=$null;ControllerSid=$controllerSid;Credential=$credential;CredentialSha256=Get-TextSha256 $credential;ArtifactSha256=$live.artifact.sha256;IntentId="certification-intent-6635-$($live.runId)";Attestation=$null;CanonicalIdentity=$null;QueueAudit=$Observer.Context.QueueAudit;QueueDatabaseNonMutation=$null;Created=[ordered]@{Service=$false;ForeignService=$false;SubstDrive=$null;Junction=$null;Symbolic=$null};ProcessIds=$Observer.Context.ProcessIds}
    foreach($path in @($installRoot,$publicationRoot,$evidenceRoot,$aliasRoot)){[IO.Directory]::CreateDirectory($path)|Out-Null}
    Copy-Item $live.artifact.executable $executable -Force
    $image='"{0}" service --config "{1}"'-f$executable,$configPath
    & "$env:SystemRoot\System32\sc.exe" create $serviceName binPath= $image start= demand obj= 'NT AUTHORITY\LocalService'|Out-Null
    if($LASTEXITCODE-ne 0){throw 'Disposable broker service creation failed'};$live.context.Created.Service=$true
    & "$env:SystemRoot\System32\sc.exe" sidtype $serviceName restricted|Out-Null;& "$env:SystemRoot\System32\sc.exe" privs $serviceName SeChangeNotifyPrivilege|Out-Null
    $live.context.ServiceSid=Resolve-ServiceSid $serviceName;Set-DisposableInstallAcl $installRoot $live.context.ServiceSid;Set-DisposableInstallAcl $evidenceRoot $live.context.ServiceSid;Grant-DisposableEvidenceSid $evidenceRoot $controllerSid;Set-ProtectedRootAcl $publicationRoot $live.context.ServiceSid
    Write-JsonFile $configPath (New-BrokerConfig $live.context)
    if(-not(Start-CertificationService $live.context)){throw 'Disposable broker did not start and attest'};$live.context.CanonicalIdentity=$live.context.Attestation.workspace
    $serviceProcess=Get-CimInstance Win32_Service -Filter "Name='$serviceName'" -ErrorAction SilentlyContinue;if($serviceProcess.ProcessId){[void]$live.context.ProcessIds.Add([int]$serviceProcess.ProcessId)}
    return $live.context
  }
  $operations['RunProofOne']={param($Context,$State);return Invoke-IdentityAccessIsolationProof $Context}
  $operations['ValidateProofOne']={param($Proof,$State);return $null-ne$Proof-and$Proof.executed-eq$true-and$Proof.status-eq'PASS'}
  $operations['Cleanup']={
    param($State)
    $rollbackResult=$null
    if($live.context){$rollbackResult=Invoke-CertificationRollback $live.context}
    elseif($live.observerContext){
      if($live.observerContext.QueueAudit){$observerEvidence=Stop-QueueDatabaseAudit $live.observerContext;$observerCleared=[bool]$observerEvidence.stopped}
      else{$observerCleared=$true}
      $rollbackResult=[ordered]@{attempted=$true;succeeded=$observerCleared;error=$null;residue=[ordered]@{service=$false;foreignService=$false;process=$false;pipe=$false;credential=$false;acl=$false;directory=$false;permit=$false;token=$false;queueObserverSession=(-not$observerCleared)}}
    }
    else{$rollbackResult=[ordered]@{attempted=$true;succeeded=$true;error=$null;residue=[ordered]@{service=$false;foreignService=$false;process=$false;pipe=$false;credential=$false;acl=$false;directory=$false;permit=$false;token=$false;queueObserverSession=$false}}}
    if($live.observerRoot-and(Test-Path -LiteralPath $live.observerRoot)){Remove-Item -LiteralPath $live.observerRoot -Recurse -Force}
    return [ordered]@{attempted=$true;succeeded=[bool]$rollbackResult.succeeded;observerStopped=$(if($live.context-and$live.context.QueueDatabaseNonMutation){[bool]$live.context.QueueDatabaseNonMutation.stopped}else{[bool]$rollbackResult.succeeded});error=$rollbackResult.error;residue=$rollbackResult.residue}
  }
  $bootstrap=Invoke-CertificationBootstrapOrchestration $operations $false
  if(-not$bootstrap.complete){
    if(-not$EvidencePath){$EvidencePath=Join-Path $SourceRoot ".orbit\tmp\windows-publication-certification-blocked-$([Guid]::NewGuid().ToString('N')).json"}
    Write-JsonFile $EvidencePath $bootstrap.receipt;ConvertTo-StableObject $bootstrap.receipt|ConvertTo-Json -Depth 50;exit 1
  }
  $context=$bootstrap.state.context;$artifact=$live.artifact;$sourceCommit=$live.sourceCommit;$runId=$live.runId;$serviceName=$context.ServiceName;$publicationRoot=$context.PublicationRoot
  $proofResults=[Collections.Generic.List[object]]::new();[void]$proofResults.Add($bootstrap.state.proofOne);$rollback=$null;$fatalError=$null
  $manifest=[ordered]@{schemaVersion=2;prompt=6635;runId=$runId;runRoot=$context.RunRoot;services=@($context.ServiceName,$context.ForeignServiceName);productionResources=@('OrbitPublicationBroker',(Join-Path $env:ProgramData 'Orbit\publication-workspaces'));disposableOnly=$true;observerOperationalBeforeResources=$true}
  $manifestSha=Get-TextSha256 (ConvertTo-StableJson $manifest)
  try{
    [void]$proofResults.Add((Invoke-UnrelatedServiceAndTokenProof $context));[void]$proofResults.Add((Invoke-RestartInvalidationProof $context));[void]$proofResults.Add((Invoke-AliasCanonicalizationProof $context));[void]$proofResults.Add((Invoke-DriftProof $context))
  }catch{$fatalError=$_.Exception.ToString()}finally{
    try{$rollback=Invoke-CertificationRollback $context}catch{
      $rollbackError=$_.Exception.ToString();$serviceResidue=[bool](Get-Service $context.ServiceName -ErrorAction SilentlyContinue)
      if(-not$context.QueueDatabaseNonMutation){try{$context.QueueDatabaseNonMutation=Stop-QueueDatabaseAudit $context}catch{}}
      $rollback=[ordered]@{attempted=$true;succeeded=$false;error=$rollbackError;residue=[ordered]@{service=$serviceResidue;foreignService=[bool](Get-Service $context.ForeignServiceName -ErrorAction SilentlyContinue);process=@($context.ProcessIds|Where-Object{Get-Process -Id $_ -ErrorAction SilentlyContinue}).Count-gt 0;queueAuditProcess=$(if($context.QueueAudit-and$context.QueueAudit.Process){[bool](Get-Process -Id $context.QueueAudit.Process.Id -ErrorAction SilentlyContinue)}else{$false});credential=Test-Path $context.ConfigPath;acl=Test-Path $context.PublicationRoot;directory=Test-Path $context.RunRoot;permit=$serviceResidue;token=$serviceResidue;subst=$(if($context.Created.SubstDrive){Test-Path "$($context.Created.SubstDrive)\"}else{$false})}}
    }
  }
  $drift=@($proofResults|Where-Object name-eq'driftAndRollback')|Select-Object -First 1
  if($drift){$rollbackAssertion=New-Assertion 'rollbackLeavesNoResidue' $rollback.succeeded 'all-residue-false' $rollback.residue;$drift.assertions=@($drift.assertions)+$rollbackAssertion;$drift.observations=[ordered]@{drift=$drift.observations;rollback=$rollback};$drift.observationsDigest=Get-TextSha256 (ConvertTo-StableJson $drift.observations);$drift.executed=@($drift.assertions|Where-Object{$_.executed-ne$true}).Count-eq 0;$drift.status=if($drift.executed-and@($drift.assertions|Where-Object{$_.passed-ne$true}).Count-eq 0){'PASS'}else{'FAIL'}}
  $proofGroupsPassed=Test-AllProofsPassed @($proofResults);$queueDatabasePassed=Test-QueueDatabaseAuditPassed $context.QueueDatabaseNonMutation;$allPassed=$proofGroupsPassed-and$queueDatabasePassed;$aliasesPassed=@($proofResults|Where-Object{$_.name-eq'aliasCanonicalization'-and$_.status-eq'PASS'}).Count-eq 1;$driftPassed=@($proofResults|Where-Object{$_.name-eq'driftAndRollback'-and$_.status-eq'PASS'}).Count-eq 1;$rollbackPassed=[bool]$rollback.succeeded
  $productionRoot=Join-Path $env:ProgramData 'Orbit\publication-workspaces';$productionTouched=$serviceName-eq'OrbitPublicationBroker'-or[IO.Path]::GetFullPath($publicationRoot)-eq[IO.Path]::GetFullPath($productionRoot)
  $generation=[ordered]@{authorityEpoch='unavailable';tokenIdentity='unavailable';handleIdentity='unavailable'}
  if($context.Attestation){$generation=[ordered]@{authorityEpoch=$context.Attestation.authorityEpoch;tokenIdentity=$context.Attestation.broker.token.tokenIdentity;handleIdentity=$context.Attestation.lease.handleIdentity}}
  $workspaceIdentity=if($context.CanonicalIdentity){$context.CanonicalIdentity}else{[ordered]@{}}
  $receipt=[ordered]@{schemaVersion=2;prompt=6635;mode='elevated-certification';stage='elevated-certification';receiptAuthority='windows-publication-broker-certification-harness-v2';sourceCommit=$sourceCommit;brokerBinaryHash=$artifact.sha256;platform='win32';evidenceKind='windows-live-disposable-restricted-service-certification';implementationShipped=($sourceCommit-match'^[0-9a-f]{40}$');simulatedEvidence=$false;liveCertified=$allPassed;certificationComplete=$allPassed;windowsExclusivityProven=$allPassed;aliasesRejected=$aliasesPassed;driftFailsClosed=$driftPassed;rollbackCertified=$rollbackPassed;verdict=$(if($allPassed){'WINDOWS_EXCLUSIVITY_PROVEN'}else{'BLOCKED'});productionEnabled=$false;authorityGranted=$false;laneSelected=$false;canonicalMigrationAttempted=$false;productionResourcesMutated=$productionTouched;bootstrap=[ordered]@{branch='bootstrap-complete';events=@($bootstrap.state.events);branchInventory=Get-CertificationBootstrapBranchInventory;administratorVerified=$true;observerStarted=$true;observerOperational=$true;resourcesAllocated=$true;proofOneEntered=$true;proofOneCompleted=$true};queueDatabaseNonMutation=$context.QueueDatabaseNonMutation;serviceIdentity=[ordered]@{name=$serviceName;accountSid='S-1-5-19';serviceSid=$context.ServiceSid;sidType='restricted';disposable=($serviceName-like'OrbitBrokerCert6635*');finalState=$(if($rollback.succeeded){'removed'}else{'residue-detected'})};workspaceIdentity=$workspaceIdentity;sessionGeneration=$generation;proofResults=@($proofResults);rollback=$rollback;rollbackManifestSha256=$manifestSha;rollbackManifestComplete=[bool]$rollback.attempted;fatalError=$fatalError}
  [void](Seal-Receipt $receipt);if(-not$EvidencePath){$EvidencePath=Join-Path $SourceRoot ".orbit\tmp\windows-publication-certification-$runId.json"};Write-JsonFile $EvidencePath $receipt
  if($live.observerRoot-and(Test-Path -LiteralPath $live.observerRoot)){Remove-Item -LiteralPath $live.observerRoot -Recurse -Force}
  ConvertTo-StableObject $receipt|ConvertTo-Json -Depth 50
  if(-not$allPassed){exit 1}
}

if($MyInvocation.InvocationName-ne'.'){
  if($Mode-eq'CompileHelpers'){Invoke-CompileHelpers;exit 0}
  if($Mode-eq'Readiness'){Invoke-Readiness;exit 0}
  if($Mode-eq'StressFixture'){ConvertTo-StableObject (Invoke-CertificationStressFixture $FailureBoundary $FixtureRoot)|ConvertTo-Json -Depth 50;exit 0}
  Invoke-ElevatedCertification
}
