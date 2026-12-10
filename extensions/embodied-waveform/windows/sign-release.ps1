param(
    [Parameter(Mandatory)][string]$UnsignedInstaller,
    [Parameter(Mandatory)][string]$SignTool,
    [Parameter(Mandatory)][ValidatePattern('^[0-9A-Fa-f]{40}$')][string]$Thumbprint,
    [Parameter(Mandatory)][uri]$TimestampUrl,
    [Parameter(Mandatory)][uri]$InstallerUrl,
    [Parameter(Mandatory)][string]$OutputDirectory,
    [ValidateSet('Web', 'Desktop')][string]$Product = 'Web'
)

$ErrorActionPreference = 'Stop'
$UnsignedInstaller = (Resolve-Path -LiteralPath $UnsignedInstaller).Path
$SignTool = (Resolve-Path -LiteralPath $SignTool).Path
$record = Get-Content -LiteralPath ($UnsignedInstaller + '.json') -Raw -Encoding utf8 | ConvertFrom-Json
$appId = if ($Product -eq 'Desktop') { 'com.embodiedwaveform.desktop' } else { 'com.embodiedwaveform.agent' }
$prefix = if ($Product -eq 'Desktop') { 'embodied-waveform-desktop-' } else { 'embodied-waveform-' }
if ($record.schema -ne 1 -or $record.appId -cne $appId -or
    $record.platform -cne 'win-x64' -or $record.version -notmatch '^\d+\.\d+\.\d+$' -or $record.signed -ne $false -or
    $record.sha256 -ine (Get-FileHash -LiteralPath $UnsignedInstaller -Algorithm SHA256).Hash) {
    throw 'The source installer failed release record verification.'
}
$file = $prefix + $record.version + '-win-x64.exe'
foreach ($url in @($InstallerUrl, $TimestampUrl)) {
    if (-not $url.IsAbsoluteUri -or $url.Scheme -ne 'https' -or $url.UserInfo -or $url.Fragment) {
        throw 'Installer and timestamp URLs must use HTTPS.'
    }
}
if ($InstallerUrl.Segments[-1] -cne $file -or $InstallerUrl.Query) { throw "Installer URL must end in $file." }
$OutputDirectory = [IO.Path]::GetFullPath($OutputDirectory)
if ([IO.Directory]::Exists($OutputDirectory) -or [IO.File]::Exists($OutputDirectory)) {
    throw 'Choose a new release output directory.'
}
$pending = $OutputDirectory + '.pending-' + [Guid]::NewGuid().ToString('N')
[IO.Directory]::CreateDirectory($pending) | Out-Null
try {
    $installer = Join-Path $pending $file
    [IO.File]::Copy($UnsignedInstaller, $installer)
    & $SignTool sign /sha1 $Thumbprint /fd SHA256 /tr $TimestampUrl.AbsoluteUri /td SHA256 $installer
    if ($LASTEXITCODE -ne 0) { throw 'SignTool could not sign the installer.' }
    & $SignTool verify /pa /tw $installer
    if ($LASTEXITCODE -ne 0) { throw 'SignTool could not verify the timestamped installer.' }
    $signature = Get-AuthenticodeSignature -LiteralPath $installer
    if ($signature.Status -ne 'Valid' -or $signature.SignerCertificate.Thumbprint -ine $Thumbprint -or
        -not $signature.TimeStamperCertificate) { throw 'The signature does not match the release publisher.' }
    $hash = (Get-FileHash -LiteralPath $installer -Algorithm SHA256).Hash.ToLowerInvariant()
    $record.signed = $true
    $record.artifact = $file
    $record.sha256 = $hash
    $feed = [ordered]@{ schema = 1; appId = $record.appId; platform = $record.platform; version = $record.version
        installer = $InstallerUrl.AbsoluteUri; sha256 = $hash }
    [IO.File]::WriteAllText((Join-Path $pending 'release.json'), ($record | ConvertTo-Json))
    [IO.File]::WriteAllText((Join-Path $pending 'latest.json'), ($feed | ConvertTo-Json))
    [IO.Directory]::Move($pending, $OutputDirectory)
    Write-Output $OutputDirectory
} finally {
    if ([IO.Directory]::Exists($pending)) { [IO.Directory]::Delete($pending, $true) }
}
