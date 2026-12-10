param([Parameter(Mandatory)][string]$DesktopInstaller)

$ErrorActionPreference = 'Stop'
. (Join-Path $PSScriptRoot '..\windows\update-common.ps1')

$script:source = (Resolve-Path -LiteralPath $DesktopInstaller).ProviderPath
$metadata = [Diagnostics.FileVersionInfo]::GetVersionInfo($script:source)
$script:publisher = 'A' * 40
$product = @{ appId = 'com.embodiedwaveform.desktop'; platform = 'win-x64'; version = '0.0.0'; name = $metadata.ProductName }
$policy = @{ feed = 'https://updates.example.invalid/desktop/latest.json'; publisherThumbprint = $script:publisher }
$script:feed = @{
    schema = 1
    appId = $product.appId
    platform = $product.platform
    version = $metadata.ProductVersion
    installer = 'https://updates.example.invalid/desktop/setup.exe'
    sha256 = (Get-FileHash -LiteralPath $script:source -Algorithm SHA256).Hash
}

function Invoke-WebRequest($Uri, $MaximumRedirection, $TimeoutSec, $OutFile, [switch]$UseBasicParsing) {
    if ($MaximumRedirection -ne 0 -or $TimeoutSec -le 0 -or -not $UseBasicParsing) {
        throw 'The update request permits redirects or has no timeout.'
    }
    if ($OutFile) { Copy-Item -LiteralPath $script:source -Destination $OutFile }
    else { @{ Content = ($script:feed | ConvertTo-Json) } }
}

function Get-AuthenticodeSignature($LiteralPath) {
    if (-not (Test-Path -LiteralPath $LiteralPath)) { throw 'There is no installer to verify.' }
    @{ Status = 'Valid'; SignerCertificate = @{ Thumbprint = $script:publisher } }
}

function Assert-Rejected([scriptblock]$Operation, [string]$Message) {
    try { & $Operation } catch {
        if ($_.Exception.Message -like "*$Message*") { return }
        throw
    }
    throw "Expected rejection matching: $Message"
}

$offer = Get-ProductUpdateRelease $product $policy
if ($offer.version -cne $metadata.ProductVersion) { throw 'The desktop release was not offered.' }
$current = $product.Clone()
$current.version = $offer.version
if (Get-ProductUpdateRelease $current $policy) { throw 'An already-installed release was offered.' }

$script:feed.appId = 'com.embodiedwaveform.agent'
Assert-Rejected { Get-ProductUpdateRelease $product $policy } 'Invalid product update record'
$script:feed.appId = $product.appId
$script:feed.installer = 'https://elsewhere.example.invalid/setup.exe'
Assert-Rejected { Get-ProductUpdateRelease $product $policy } 'same update origin'
$script:feed.installer = $offer.installer

$temp = Join-Path ([IO.Path]::GetTempPath()) ('WaveformUpdateCheck-' + [Guid]::NewGuid() + '.exe')
try {
    Save-ProductUpdateInstaller $offer $product $policy $temp
    $hash = $offer.sha256
    $offer.sha256 = '0' * 64
    Assert-Rejected { Save-ProductUpdateInstaller $offer $product $policy $temp } 'Installer hash'
    $offer.sha256 = $hash
    $script:publisher = 'B' * 40
    Assert-Rejected { Save-ProductUpdateInstaller $offer $product $policy $temp } 'Installer signature'
    $script:publisher = $policy.publisherThumbprint
    $offer.version = '99.99.99'
    Assert-Rejected { Save-ProductUpdateInstaller $offer $product $policy $temp } 'Installer identity'
} finally {
    [IO.File]::Delete($temp)
}

Write-Output 'Desktop update release and installer checks passed with mocked HTTPS and Authenticode.'
