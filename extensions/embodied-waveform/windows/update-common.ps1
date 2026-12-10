# Validates the release offered by a trusted Windows update policy.
function Get-ProductHttpsUri([string]$Address) {
    $uri = $null
    if (-not [Uri]::TryCreate($Address, [UriKind]::Absolute, [ref]$uri) -or
        $uri.Scheme -ne 'https' -or $uri.UserInfo -or $uri.Fragment) { throw 'A trusted HTTPS URL is required.' }
    return $uri
}

function Get-ProductUpdateRelease($Product, $Policy) {
    $feedUri = Get-ProductHttpsUri $Policy.feed
    if ($Policy.publisherThumbprint -notmatch '^[0-9A-Fa-f]{40}$') {
        throw 'Set the approved publisher certificate thumbprint.'
    }
    $feed = (Invoke-WebRequest -Uri $feedUri -UseBasicParsing -MaximumRedirection 0 -TimeoutSec 30).Content | ConvertFrom-Json
    if ($feed.schema -ne 1 -or $feed.appId -cne $Product.appId -or $feed.platform -cne $Product.platform -or
        $feed.version -notmatch '^\d+\.\d+\.\d+$' -or $feed.sha256 -notmatch '^[0-9A-Fa-f]{64}$') {
        throw 'Invalid product update record.'
    }
    if ([version]$feed.version -le [version]$Product.version) { return }
    $installer = Get-ProductHttpsUri $feed.installer
    if ($installer.Authority -ine $feedUri.Authority) { throw 'Host the feed and installer on the same update origin.' }
    return $feed
}

# Downloads to a caller-owned temporary file and verifies the signed product identity.
function Save-ProductUpdateInstaller($Release, $Product, $Policy, [string]$Destination) {
    $installer = Get-ProductHttpsUri $Release.installer
    Invoke-WebRequest -Uri $installer -UseBasicParsing -MaximumRedirection 0 -TimeoutSec 1800 -OutFile $Destination
    if ((Get-FileHash -LiteralPath $Destination -Algorithm SHA256).Hash -ine $Release.sha256) {
        throw 'Installer hash does not match the approved update record.'
    }
    $signature = Get-AuthenticodeSignature -LiteralPath $Destination
    if ($signature.Status -ne 'Valid' -or $signature.SignerCertificate.Thumbprint -ine $Policy.publisherThumbprint) {
        throw 'Installer signature does not match the approved publisher.'
    }
    $installerVersion = [Diagnostics.FileVersionInfo]::GetVersionInfo($Destination)
    if ($installerVersion.ProductName -cne $Product.name -or $installerVersion.ProductVersion -cne $Release.version) {
        throw 'Installer identity does not match the product update record.'
    }
}
