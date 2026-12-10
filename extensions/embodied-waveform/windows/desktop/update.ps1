param(
    [Parameter(Mandatory)][ValidateSet('Check', 'Install')][string]$Action,
    [ValidatePattern('^\d+\.\d+\.\d+$')][string]$Version,
    [int]$DesktopPid,
    [int]$BackendPid,
    [ValidateSet('en', 'zh')][string]$Language = 'en'
)

$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
. (Join-Path $PSScriptRoot 'update-common.ps1')

function Send-UpdateStatus([string]$Status, [string]$AvailableVersion) {
    [Console]::Out.WriteLine((@{ status = $Status; version = $AvailableVersion } | ConvertTo-Json -Compress))
    [Console]::Out.Flush()
}

$temp = $null
$desktop = $null
$backend = $null
$handoff = $false
try {
    $policyPath = Join-Path $PSScriptRoot 'update-policy.json'
    if (-not (Test-Path -LiteralPath $policyPath -PathType Leaf)) {
        Send-UpdateStatus 'unconfigured'
        exit 0
    }
    $policy = Get-Content -LiteralPath $policyPath -Raw -Encoding UTF8 | ConvertFrom-Json
    $package = Get-Content -LiteralPath (Join-Path $PSScriptRoot 'package.json') -Raw -Encoding UTF8 | ConvertFrom-Json
    $product = @{ appId = $package.appId; name = $package.installerProductName; platform = 'win-x64'; version = $package.version }
    $release = Get-ProductUpdateRelease $product $policy
    if ($Action -eq 'Check') {
        if ($release) { Send-UpdateStatus 'available' $release.version } else { Send-UpdateStatus 'current' $product.version }
        exit 0
    }
    if (-not $release -or $release.version -cne $Version) {
        Send-UpdateStatus 'release-changed'
        exit 0
    }

    # Keep handles to the original processes across the installation handoff.
    $desktop = [Diagnostics.Process]::GetProcessById($DesktopPid)
    $null = $desktop.Handle
    if ($BackendPid -gt 0) {
        try { $backend = [Diagnostics.Process]::GetProcessById($BackendPid) } catch [ArgumentException] {
            # The Host has already exited.
        }
    }
    if ($backend) { $null = $backend.Handle }
    $temp = Join-Path ([IO.Path]::GetTempPath()) ('EmbodiedWaveformDesktop-' + [Guid]::NewGuid() + '.exe')
    Save-ProductUpdateInstaller $release $product $policy $temp
    Send-UpdateStatus 'ready' $release.version
    if ([Console]::In.ReadLine() -cne 'install') { exit 0 }
    Send-UpdateStatus 'installing' $release.version
    $handoff = $true

    if (-not $desktop.WaitForExit(30000) -or ($backend -and -not $backend.WaitForExit(30000))) {
        throw 'The application or local Host is still running.'
    }
    $installer = Start-Process -FilePath $temp -Wait -PassThru
    if ($installer.ExitCode -notin @(0, 1)) { throw "Installer returned exit code $($installer.ExitCode)." }
} catch {
    if ($handoff) {
        $copy = Get-Content -LiteralPath (Join-Path $PSScriptRoot 'desktop-copy.json') -Raw -Encoding UTF8 | ConvertFrom-Json
        Add-Type -AssemblyName System.Windows.Forms
        $null = [System.Windows.Forms.MessageBox]::Show($copy.$Language.installFailed, $copy.$Language.check,
            [System.Windows.Forms.MessageBoxButtons]::OK, [System.Windows.Forms.MessageBoxIcon]::Error)
    } else {
        Send-UpdateStatus 'failed'
    }
    exit 1
} finally {
    if ($desktop) { $desktop.Dispose() }
    if ($backend) { $backend.Dispose() }
    if ($temp) { [IO.File]::Delete($temp) }
}
