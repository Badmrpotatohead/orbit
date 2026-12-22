[CmdletBinding()]
param(
  [string]$SourceRoot,
  [ValidateRange(1,25)][int]$Iterations = 3
)

$ErrorActionPreference='Stop'
Set-StrictMode -Version Latest
if(-not$SourceRoot){$SourceRoot=Split-Path -Parent $PSScriptRoot}
$controllerPath=Join-Path $SourceRoot 'scripts\windows-publication-broker.ps1'

function Assert-Stress {
  param([bool]$Condition,[string]$Message)
  if(-not$Condition){throw $Message}
}

function Get-FunctionMap {
  param([string]$Source)
  $tokens=$null;$errors=$null;$ast=[Management.Automation.Language.Parser]::ParseInput($Source,[ref]$tokens,[ref]$errors)
  $map=@{}
  foreach($fn in @($ast.FindAll({param($node)$node-is[Management.Automation.Language.FunctionDefinitionAst]},$true))){$map[$fn.Name]=$fn}
  return [ordered]@{Ast=$ast;Tokens=@($tokens);Errors=@($errors);Functions=$map}
}

function Get-ReachableFunctions {
  param($FunctionMap,[string]$Entry)
  $visited=[Collections.Generic.HashSet[string]]::new([StringComparer]::OrdinalIgnoreCase);$pending=[Collections.Generic.Stack[string]]::new();$pending.Push($Entry)
  while($pending.Count-gt 0){
    $name=$pending.Pop();if(-not$visited.Add($name)){continue}
    if(-not$FunctionMap.ContainsKey($name)){continue}
    foreach($command in @($FunctionMap[$name].FindAll({param($node)$node-is[Management.Automation.Language.CommandAst]},$true))){
      $called=$command.GetCommandName();if($called-and$FunctionMap.ContainsKey($called)-and-not$visited.Contains($called)){$pending.Push($called)}
    }
  }
  return @($visited|Sort-Object)
}

function Invoke-IsolatedAddType {
  param([string]$Code)
  $powerShell=[PowerShell]::Create()
  try{
    [void]$powerShell.AddScript('param($code) Add-Type -TypeDefinition $code -ErrorAction Stop').AddArgument($Code)
    try{[void]$powerShell.Invoke();return [ordered]@{passed=(-not$powerShell.HadErrors);errors=@($powerShell.Streams.Error|ForEach-Object{$_.ToString()})}}
    catch{return [ordered]@{passed=$false;errors=@($_.Exception.ToString())+@($powerShell.Streams.Error|ForEach-Object{$_.ToString()})}}
  }finally{$powerShell.Dispose()}
}

function Get-GitSource {
  param([string]$Revision,[string]$Path)
  $value=(& git -C $SourceRoot show "${Revision}:$Path" 2>$null|Out-String)
  if($LASTEXITCODE-ne 0-or-not$value){throw "Unable to read $Path at $Revision"}
  return $value
}

function Get-ResidueInventory {
  $services=@(Get-Service -Name 'OrbitBrokerCert6635*','OrbitBrokerForeign6635*' -ErrorAction SilentlyContinue|ForEach-Object{$_.Name}|Sort-Object)
  $processes=@(Get-Process -Name 'OrbitPublicationBroker' -ErrorAction SilentlyContinue|ForEach-Object{$_.Id}|Sort-Object)
  $pipes=@();try{$pipes=@(Get-ChildItem -LiteralPath '\\.\pipe\' -ErrorAction Stop|Where-Object{$_.Name-like'OrbitPublicationBroker.Certification.6635*'}|ForEach-Object{$_.Name}|Sort-Object)}catch{$pipes=@("inventory-error:$($_.Exception.GetType().Name)")}
  $credentials=@();try{$credentials=@(& "$env:SystemRoot\System32\cmdkey.exe" /list 2>$null|Where-Object{$_-match'OrbitBrokerCert6635'}|ForEach-Object{$_.Trim()}|Sort-Object)}catch{$credentials=@("inventory-error:$($_.Exception.GetType().Name)")}
  $sessions=@();try{$sessions=@(& "$env:SystemRoot\System32\logman.exe" query -ets 2>$null|Where-Object{$_-match'OrbitBrokerQueueAudit6635'}|ForEach-Object{$_.Trim()}|Sort-Object)}catch{$sessions=@("inventory-error:$($_.Exception.GetType().Name)")}
  $directories=@()
  $certificationRoot=Join-Path $env:ProgramData 'Orbit\publication-broker-certification'
  if(Test-Path -LiteralPath $certificationRoot){$directories+=@((Get-ChildItem -LiteralPath $certificationRoot -Directory -ErrorAction SilentlyContinue|ForEach-Object{$_.FullName}|Sort-Object))}
  $directories+=@((Get-ChildItem -LiteralPath (Join-Path $SourceRoot '.orbit\tmp') -Directory -Filter 'windows-certification-stress-*' -ErrorAction SilentlyContinue|ForEach-Object{$_.FullName}|Sort-Object))
  return [ordered]@{services=$services;processes=$processes;pipes=$pipes;credentials=$credentials;directories=@($directories|Sort-Object);acl=@();permits=@();tokens=@();etwSessions=$sessions}
}

$hostExecutable=[Diagnostics.Process]::GetCurrentProcess().MainModule.FileName
Assert-Stress ($PSVersionTable.PSEdition-eq'Desktop'-and$PSVersionTable.PSVersion.Major-eq 5) 'Stress harness requires Windows PowerShell 5.1 Desktop'
Assert-Stress ($hostExecutable-match'WindowsPowerShell\\v1\.0\\powershell\.exe$') 'Stress harness did not run under powershell.exe 5.1'

$source=Get-Content -LiteralPath $controllerPath -Raw
$parsed=Get-FunctionMap $source
Assert-Stress ($parsed.Errors.Count-eq 0) ('Controller parser errors: '+(@($parsed.Errors|ForEach-Object{$_.Message})-join'; '))
$ambiguousTokens=@($parsed.Tokens|Where-Object{$_.Text-match'^(?i:return\[|throw[\x27\x22]|return\[ordered\])'}|ForEach-Object{$_.Text})
Assert-Stress ($ambiguousTokens.Count-eq 0) ('Adjacent keyword/type-expression token hazards remain: '+($ambiguousTokens-join', '))
$tokenKinds=@($parsed.Tokens|ForEach-Object{$_.Kind.ToString()}|Sort-Object -Unique)
Assert-Stress ($tokenKinds-contains'Return') 'Full-file token stream contains no Return token'
Assert-Stress ($tokenKinds-contains'Throw') 'Full-file token stream contains no Throw token'

$addTypePattern=[regex]"(?s)Add-Type\s+-TypeDefinition\s+@'\r?\n(?<code>.*?)\r?\n'@"
$addTypeBlocks=@($addTypePattern.Matches($source))
Assert-Stress ($addTypeBlocks.Count-gt 0) 'No embedded Add-Type C# blocks were found'
$compiledBlocks=@()
foreach($match in $addTypeBlocks){$compile=Invoke-IsolatedAddType $match.Groups['code'].Value;Assert-Stress $compile.passed ('Embedded Add-Type block failed Windows PowerShell 5.1 compilation: '+($compile.errors-join'; '));$compiledBlocks+=$compile}

. $controllerPath -SourceRoot $SourceRoot
$helperCoverage=[Collections.Generic.List[string]]::new()
$stable=ConvertTo-StableJson ([ordered]@{z=2;a=1});Assert-Stress ($stable-eq'{"a":1,"z":2}') 'ConvertTo-StableObject/ConvertTo-StableJson failed';[void]$helperCoverage.Add('ConvertTo-StableObject');[void]$helperCoverage.Add('ConvertTo-StableJson')
Assert-Stress ((Get-TextSha256 'stress')-match'^[0-9a-f]{64}$') 'Get-TextSha256 failed';[void]$helperCoverage.Add('Get-TextSha256')
$credential=New-RandomCredential;$credentialBytes=[Convert]::FromBase64String($credential);Assert-Stress ($credentialBytes.Length-eq 32) 'New-RandomCredential failed';[Array]::Clear($credentialBytes,0,$credentialBytes.Length);$credential=$null;[void]$helperCoverage.Add('New-RandomCredential')
Assert-Stress ((Get-FileSha256 $controllerPath)-match'^[0-9a-f]{64}$') 'Get-FileSha256 failed';[void]$helperCoverage.Add('Get-FileSha256')
Assert-Stress ((Get-SourceCommit)-match'^[0-9a-f]{40}$') 'Get-SourceCommit failed';[void]$helperCoverage.Add('Get-SourceCommit')
[void](Test-IsElevated);[void]$helperCoverage.Add('Test-IsElevated')
$embedded=Initialize-EmbeddedHelpers;Assert-Stress $embedded.complete 'Initialize-EmbeddedHelpers failed';[void]$helperCoverage.Add('Initialize-EmbeddedHelpers')
$assertion=New-Assertion 'stress' $true $true $true;[void]$helperCoverage.Add('New-Assertion')
$proof=New-ProofResult 'stress' 'windows-simulated-stress' @($assertion) ([ordered]@{simulated=$true});Assert-Stress ($proof.status-eq'PASS') 'New-ProofResult failed';[void]$helperCoverage.Add('New-ProofResult')
Assert-Stress (-not(Test-AllProofsPassed @($proof))) 'Test-AllProofsPassed accepted incomplete simulated proof';[void]$helperCoverage.Add('Test-AllProofsPassed')
$sealProbe=[ordered]@{kind='stress';complete=$true};[void](Seal-Receipt $sealProbe);Assert-Stress ($sealProbe.evidenceDigest-match'^[0-9a-f]{64}$') 'Seal-Receipt failed';[void]$helperCoverage.Add('Seal-Receipt')
$harnessCompleteness=Test-HarnessCompleteness;Assert-Stress $harnessCompleteness.complete 'Test-HarnessCompleteness failed';[void]$helperCoverage.Add('Test-HarnessCompleteness')
$configContext=[pscustomobject][ordered]@{ServiceName='Stress';ServiceSid='S-1-5-80-1-2-3-4-5';ControllerSid='S-1-0-0';CredentialSha256=('0'*64);PipeName='Stress';PublicationRoot=(Join-Path $SourceRoot '.orbit\tmp');ArtifactSha256=('1'*64)}
$config=New-BrokerConfig $configContext;Assert-Stress ($config.policySha256-match'^[0-9a-f]{64}$') 'New-BrokerConfig failed';[void]$helperCoverage.Add('New-BrokerConfig')
$auditContext=[pscustomobject][ordered]@{RunRoot=(Join-Path $SourceRoot '.orbit\tmp\observer-planned');QueueDatabasePath=(Join-Path $SourceRoot '.orbit\tmp\queue-fixture.db')}
$audit=[pscustomobject][ordered]@{SessionName='StressObserver';ReadyPath=(Join-Path $SourceRoot '.orbit\tmp\observer.ready');StopPath=(Join-Path $SourceRoot '.orbit\tmp\observer.stop');ResultPath=(Join-Path $SourceRoot '.orbit\tmp\observer-result.json')}
$auditConfig=New-QueueDatabaseAuditConfiguration $auditContext $audit;Assert-Stress ($auditConfig.sessionName-eq'StressObserver'-and$auditConfig.queueDatabasePath-eq[IO.Path]::GetFullPath($auditContext.QueueDatabasePath)) 'New-QueueDatabaseAuditConfiguration failed';[void]$helperCoverage.Add('New-QueueDatabaseAuditConfiguration')
[void](Get-QueueDatabasePath);[void]$helperCoverage.Add('Get-QueueDatabasePath')
Assert-Stress (-not(Test-QueueDatabaseAuditPassed $null)) 'Test-QueueDatabaseAuditPassed accepted missing evidence';[void]$helperCoverage.Add('Test-QueueDatabaseAuditPassed')
$missingHelpers=@($requiredPureCertificationHelpers|Where-Object{$_-notin$helperCoverage});$extraHelpers=@($helperCoverage|Where-Object{$_-notin$requiredPureCertificationHelpers})
Assert-Stress ($missingHelpers.Count-eq 0-and$extraHelpers.Count-eq 0) ('Pure helper inventory mismatch; missing='+($missingHelpers-join',')+' extra='+($extraHelpers-join','))

$reachable=Get-ReachableFunctions $parsed.Functions 'Invoke-Readiness'
$forbiddenReachable=@('Test-IsElevated','Enable-TokenPrivilege','New-RandomCredential','Get-QueueDatabasePath','Start-QueueDatabaseAudit','Stop-QueueDatabaseAudit','Start-CertificationService','Stop-CertificationService','Set-ProtectedRootAcl','Set-DisposableInstallAcl','Grant-DisposableEvidenceSid','Invoke-CertificationRollback','Invoke-ElevatedCertification','Invoke-CertificationBootstrapOrchestration')
$readinessViolations=@($forbiddenReachable|Where-Object{$_-in$reachable})
Assert-Stress ($readinessViolations.Count-eq 0) ('Readiness reaches privileged or production operations: '+($readinessViolations-join', '))
$readinessText=@($reachable|Where-Object{$parsed.Functions.ContainsKey($_)}|ForEach-Object{$parsed.Functions[$_].Extent.Text})-join[Environment]::NewLine
$privilegedPatterns=@('\$env:ProgramData','\\queue\.db','Start-Process\b','-Verb\s+RunAs','\bsc\.exe\b','\bSet-Acl\b','\bNew-Service\b','\bStart-Service\b','\bStop-Service\b')
$readinessPatternViolations=@($privilegedPatterns|Where-Object{$readinessText-match$_})
Assert-Stress ($readinessPatternViolations.Count-eq 0) ('Readiness source contains prohibited API patterns: '+($readinessPatternViolations-join', '))

$bootstrapSource=$parsed.Functions['Invoke-CertificationBootstrapOrchestration'].Extent.Text+[Environment]::NewLine+$parsed.Functions['Invoke-CertificationStressFixture'].Extent.Text
$branchAssignmentPattern=[regex]'\$state\.branch\s*=\s*''(?<branch>[^'']+)''|(?m)^\s*''[^'']+''\s*\{\s*''(?<branch>[^'']+)''\s*\}'
$cleanupBranchPattern=[regex]'\$state\.events\.Add\(''(?<branch>cleanup-(?:complete|failed)|blocked-receipt-sealed)''\)'
$declaredBranches=@(@($branchAssignmentPattern.Matches($bootstrapSource))+@($cleanupBranchPattern.Matches($bootstrapSource))|ForEach-Object{$_.Groups['branch'].Value}|Where-Object{$_}|Sort-Object -Unique)
$inventoryBeforeExecution=@(Get-CertificationBootstrapBranchInventory|Sort-Object -Unique)
$undeclaredSourceBranches=@($declaredBranches|Where-Object{$_-notin$inventoryBeforeExecution})
$staleInventoryBranches=@($inventoryBeforeExecution|Where-Object{$_-notin$declaredBranches})
Assert-Stress ($undeclaredSourceBranches.Count-eq 0-and$staleInventoryBranches.Count-eq 0) ('Bootstrap source branch classification mismatch; unclassified='+($undeclaredSourceBranches-join',')+' stale='+($staleInventoryBranches-join','))

$legacyCompileSource=Get-GitSource 'c028e7eae1e83707825bb8152f6dfa5cfd3dc415' 'scripts/windows-publication-broker.ps1'
$legacyCompileBlock=@($addTypePattern.Matches($legacyCompileSource))[0].Groups['code'].Value
$legacyCompile=Invoke-IsolatedAddType $legacyCompileBlock
Assert-Stress (-not$legacyCompile.passed-and$legacyCompileBlock-match'\bout\s+var\b') 'Prompt #6637 Add-Type compiler failure was not reproduced'
$legacyTokenSource=Get-GitSource 'a354a2c5f23aa8ff949482be771b4dbb3c701dc8' 'scripts/windows-publication-broker.ps1'
$legacyTokenParsed=Get-FunctionMap $legacyTokenSource;$legacyCredential=$legacyTokenParsed.Functions['New-RandomCredential']
$legacyTokenKinds=@($legacyTokenParsed.Tokens|Where-Object{$_.Extent.StartOffset-ge$legacyCredential.Extent.StartOffset-and$_.Extent.EndOffset-le$legacyCredential.Extent.EndOffset}|ForEach-Object{$_.Text})
Assert-Stress (@($legacyTokenKinds|Where-Object{$_.StartsWith('return[')}).Count-gt 0) 'Prompt #6639b adjacent return token failure was not reproduced'
$legacyReadinessSource=Get-GitSource 'a005aac493f85186f6c8dae49ccf3ce540ef7410' 'scripts/windows-publication-broker.ps1'
$legacyReadinessParsed=Get-FunctionMap $legacyReadinessSource;$legacyReachable=Get-ReachableFunctions $legacyReadinessParsed.Functions 'Invoke-Readiness'
Assert-Stress ('Start-QueueDatabaseAudit'-in$legacyReachable) 'Prompt #6654 readiness-to-ETW privilege violation was not reproduced'

$beforeResidue=Get-ResidueInventory
$boundaries=@('administrator-authority','observer-start','observer-operational','resource-allocation','proof-one-entry','proof-one-completion','cleanup-first-attempt','none')
$expectedBranches=[ordered]@{'administrator-authority'='administrator-authority-rejected';'observer-start'='observer-start-failed';'observer-operational'='observer-operationality-failed';'resource-allocation'='resource-allocation-failed';'proof-one-entry'='proof-one-entry-failed';'proof-one-completion'='proof-one-completion-failed';'cleanup-first-attempt'='proof-one-completion-failed';'none'='bootstrap-complete'}
$covered=[Collections.Generic.HashSet[string]]::new([StringComparer]::OrdinalIgnoreCase);$runs=[Collections.Generic.List[object]]::new()
for($iteration=1;$iteration-le$Iterations;$iteration++){
  foreach($boundary in $boundaries){
    $root=Join-Path $SourceRoot ".orbit\tmp\windows-certification-stress-$iteration-$boundary-$([Guid]::NewGuid().ToString('N'))"
    $run=Invoke-CertificationStressFixture $boundary $root
    Assert-Stress ($run.branch-eq$expectedBranches[$boundary]) "Unexpected branch for ${boundary}: $($run.branch)"
    Assert-Stress $run.complete "Fixture did not seal and clean at $boundary"
    Assert-Stress (-not$run.fixtureRootExists-and-not(Test-Path -LiteralPath $root)) "Fixture directory residue at $boundary"
    Assert-Stress ($run.receipt.mode-eq'certification-fixture'-and$run.receipt.evidenceKind-like'windows-simulated-*'-and$run.receipt.simulatedEvidence-eq$true) "Fixture evidence mislabeled at $boundary"
    Assert-Stress ($run.receipt.verdict-eq'BLOCKED'-and$run.receipt.liveCertified-eq$false-and$run.receipt.windowsExclusivityProven-eq$false) "Fixture evidence could certify at $boundary"
    $digest=$run.receipt.evidenceDigest;[void](Seal-Receipt $run.receipt);Assert-Stress ($run.receipt.evidenceDigest-eq$digest) "Fixture receipt seal was unstable at $boundary"
    foreach($branch in $run.coveredBranches){[void]$covered.Add($branch)}
    [void]$runs.Add([ordered]@{iteration=$iteration;boundary=$boundary;branch=$run.branch;events=$run.events;cleanupSucceeded=$run.cleanup.succeeded;cleanupBoundaries=$run.cleanup.boundaries;receipt=[ordered]@{evidenceDigest=$run.receipt.evidenceDigest;mode=$run.receipt.mode;evidenceKind=$run.receipt.evidenceKind;verdict=$run.receipt.verdict;liveCertified=$run.receipt.liveCertified;windowsExclusivityProven=$run.receipt.windowsExclusivityProven}})
  }
}
$inventory=@(Get-CertificationBootstrapBranchInventory|Sort-Object -Unique);$coveredList=@($covered|Sort-Object -Unique)
$uncovered=@($inventory|Where-Object{$_-notin$coveredList});$unclassified=@($coveredList|Where-Object{$_-notin$inventory})
Assert-Stress ($uncovered.Count-eq 0-and$unclassified.Count-eq 0) ('Bootstrap branch inventory mismatch; uncovered='+($uncovered-join',')+' unclassified='+($unclassified-join','))
$afterResidue=Get-ResidueInventory
Assert-Stress ((ConvertTo-StableJson $afterResidue)-eq(ConvertTo-StableJson $beforeResidue)) 'Machine residue inventory changed across stress fixtures'
Assert-Stress (@($afterResidue.services+$afterResidue.processes+$afterResidue.pipes+$afterResidue.credentials+$afterResidue.directories+$afterResidue.etwSessions).Count-eq 0) 'Certification-specific machine residue was present after stress fixtures'

$result=[ordered]@{mode='windows-powershell-5.1-certification-stress';hostExecutable=$hostExecutable;windowsPowerShell51=$true;iterations=$Iterations;parser=[ordered]@{complete=$true;tokenKinds=$tokenKinds;ambiguousTokens=$ambiguousTokens};addType=[ordered]@{blockCount=$addTypeBlocks.Count;compiled=$true};pureHelpers=[ordered]@{required=$requiredPureCertificationHelpers;executed=@($helperCoverage);complete=$true};readinessBoundary=[ordered]@{reachableFunctions=$reachable;forbiddenReachable=$readinessViolations;prohibitedPatterns=$readinessPatternViolations;complete=$true};legacyFailures=[ordered]@{prompt6637AddTypeCompilerFailure=$true;prompt6639bAdjacentReturnTokenFailure=$true;prompt6654ReadinessEtwPrivilegeFailure=$true;complete=$true};bootstrap=[ordered]@{branchInventory=$inventory;sourceBranches=$declaredBranches;coveredBranches=$coveredList;runCount=$runs.Count;runs=@($runs);complete=$true};residue=[ordered]@{before=$beforeResidue;after=$afterResidue;complete=$true};liveCertified=$false;windowsExclusivityProven=$false;complete=$true}
ConvertTo-StableObject $result|ConvertTo-Json -Depth 50
