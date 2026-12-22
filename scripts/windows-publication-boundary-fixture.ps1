param(
  [Parameter(Mandatory = $true)][string]$FixturePath,
  [ValidateSet('Protect', 'Restore', 'Cleanup')][string]$Mode = 'Protect',
  [string]$BrokerSid = 'S-1-5-18'
)

$ErrorActionPreference = 'Stop'
$resolved = [System.IO.Path]::GetFullPath($FixturePath)
$currentIdentity = [System.Security.Principal.WindowsIdentity]::GetCurrent()
$currentSid = $currentIdentity.User.Value
$currentSidObject = New-Object System.Security.Principal.SecurityIdentifier($currentSid)
$brokerSidObject = New-Object System.Security.Principal.SecurityIdentifier($BrokerSid)

if ($Mode -eq 'Restore' -or $Mode -eq 'Cleanup') {
  $restoreIdentity = if ($env:USERNAME) { $env:USERNAME } else { $currentIdentity.Name }
  $grant = '{0}:(OI)(CI)F' -f $restoreIdentity
  & "$env:SystemRoot\System32\icacls.exe" $resolved /grant:r $grant /T /C /Q | Out-Null
  if ($LASTEXITCODE -ne 0) { throw "Fixture ACL grant restore failed with exit code $LASTEXITCODE" }
  & "$env:SystemRoot\System32\icacls.exe" $resolved /remove:d $restoreIdentity /T /C /Q | Out-Null
  if ($LASTEXITCODE -ne 0) { throw "Fixture ACL deny removal failed with exit code $LASTEXITCODE" }
  $removed = $false
  if ($Mode -eq 'Cleanup') {
    $fixtureParent = [System.IO.Directory]::GetParent($resolved)
    $scratchDirectory = $fixtureParent.Parent
    $orbitDirectory = $scratchDirectory.Parent
    $unexpectedFixture = -not $fixtureParent.Name.StartsWith('publication-boundary-', [System.StringComparison]::Ordinal)
    $unexpectedScratch = $scratchDirectory.Name -ne 'tmp'
    $unexpectedOrbit = $orbitDirectory.Name -ne '.orbit'
    if ($unexpectedFixture -or $unexpectedScratch -or $unexpectedOrbit) {
      throw 'Refusing to remove an unexpected fixture path'
    }
    [System.IO.Directory]::Delete($fixtureParent.FullName, $true)
    $removed = $true
  }
  @{ restored = $true; removed = $removed; fixturePath = $resolved } | ConvertTo-Json -Compress
  exit 0
}

$fixtureDirectory = New-Object System.IO.DirectoryInfo($resolved)
$acl = $fixtureDirectory.GetAccessControl()
foreach ($rule in @($acl.Access)) {
  [void]$acl.RemoveAccessRuleSpecific($rule)
}
$acl.SetAccessRuleProtection($true, $false)
$denyRule = New-Object System.Security.AccessControl.FileSystemAccessRule(
  $currentSidObject,
  [System.Security.AccessControl.FileSystemRights]::FullControl,
  [System.Security.AccessControl.InheritanceFlags]'ContainerInherit, ObjectInherit',
  [System.Security.AccessControl.PropagationFlags]::None,
  [System.Security.AccessControl.AccessControlType]::Deny
)
$allowRule = New-Object System.Security.AccessControl.FileSystemAccessRule(
  $brokerSidObject,
  [System.Security.AccessControl.FileSystemRights]::Modify,
  [System.Security.AccessControl.InheritanceFlags]'ContainerInherit, ObjectInherit',
  [System.Security.AccessControl.PropagationFlags]::None,
  [System.Security.AccessControl.AccessControlType]::Allow
)
[void]$acl.AddAccessRule($denyRule)
[void]$acl.AddAccessRule($allowRule)
$attributes = [System.IO.File]::GetAttributes($resolved)
$fixtureDirectory.SetAccessControl($acl)

$observed = $acl
$sddl = $observed.Sddl
$sha = [System.Security.Cryptography.SHA256]::Create()
try {
  $fingerprint = [BitConverter]::ToString($sha.ComputeHash([System.Text.Encoding]::UTF8.GetBytes($sddl))).Replace('-', '').ToLowerInvariant()
} finally {
  $sha.Dispose()
}
$allowed = @($observed.Access | Where-Object AccessControlType -eq 'Allow' | ForEach-Object { $_.IdentityReference.Translate([System.Security.Principal.SecurityIdentifier]).Value } | Sort-Object -Unique)
$denied = @($observed.Access | Where-Object AccessControlType -eq 'Deny' | ForEach-Object { $_.IdentityReference.Translate([System.Security.Principal.SecurityIdentifier]).Value } | Sort-Object -Unique)
[ordered]@{
  provider = 'windows-temporary-acl-fixture-v1'
  providerAvailable = $true
  fixturePath = $resolved
  canonicalPath = $resolved
  ownerSid = (New-Object System.Security.Principal.NTAccount($observed.Owner)).Translate([System.Security.Principal.SecurityIdentifier]).Value
  brokerSid = $BrokerSid
  ordinaryOrbitSid = $currentSid
  allowedSids = $allowed
  deniedSids = $denied
  inheritanceProtected = $observed.AreAccessRulesProtected
  canonicalAcl = $observed.AreAccessRulesCanonical
  securityDescriptorFingerprint = $fingerprint
  securityDescriptorSddl = $sddl
  postApplyDescriptorReadable = $false
  rootIsReparsePoint = [bool]($attributes -band [System.IO.FileAttributes]::ReparsePoint)
  persistentPrincipalCreated = $false
  privilegedProductionMutationPerformed = $false
} | ConvertTo-Json -Depth 8 -Compress
