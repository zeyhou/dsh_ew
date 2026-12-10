param(
    [Parameter(Mandatory, Position = 0)]
    [ValidateSet('Launch', 'Probe', 'Backup', 'Restore', 'Update')]
    [string]$Action,
    [string]$File,
    [string]$DataRoot = (Join-Path $env:LOCALAPPDATA 'EmbodiedWaveform\Data'),
    [string]$Policy = (Join-Path $env:ProgramData 'EmbodiedWaveform\update.json'),
    [ValidateRange(0, 65535)][int]$Port,
    [switch]$NoOpen
)

$ErrorActionPreference = 'Stop'
$product = Get-Content -LiteralPath (Join-Path $PSScriptRoot 'release.json') -Raw -Encoding utf8 | ConvertFrom-Json
if (-not $PSBoundParameters.ContainsKey('Port')) { $Port = $product.port }
$DataRoot = [IO.Path]::GetFullPath($DataRoot)
$dataParent = Split-Path -Parent $DataRoot
$runtime = Join-Path $PSScriptRoot 'runtime'
$node = Join-Path $runtime 'node.exe'
$cli = Join-Path $runtime 'node_modules\@deepseek-ai\dsh\lib\bin.js'

function Copy-ProductData([string]$Source, [string]$Destination) {
    $sourceItem = Get-Item -LiteralPath $Source -Force
    if ($sourceItem.Attributes -band [IO.FileAttributes]::ReparsePoint) {
        throw "Backups require regular files and directories. Found a link at $Source."
    }
    [IO.Directory]::CreateDirectory($Destination) | Out-Null
    foreach ($item in Get-ChildItem -LiteralPath $Source -Force) {
        if ($item.Name -in @('.credentials.yaml', '.env', 'node_modules', 'cordis.yml')) { continue }
        if ($item.Attributes -band [IO.FileAttributes]::ReparsePoint) {
            throw "Backups require regular files and directories. Found a link at $($item.FullName)."
        }
        $target = Join-Path $Destination $item.Name
        if ($item.PSIsContainer) { Copy-ProductData $item.FullName $target }
        else { [IO.File]::Copy($item.FullName, $target) }
    }
}

function Expand-ProductBackup([string]$ArchivePath, [string]$Stage) {
    $archive = [IO.Compression.ZipFile]::OpenRead($ArchivePath)
    try {
        $metadata = @($archive.Entries | Where-Object { $_.FullName -ceq 'backup.json' })
        if ($metadata.Count -ne 1 -or $metadata[0].Length -gt 4096) { throw 'Missing or invalid backup metadata.' }
        $reader = New-Object IO.StreamReader($metadata[0].Open())
        try { $backup = $reader.ReadToEnd() | ConvertFrom-Json }
        finally { $reader.Dispose() }
        if ($backup.schema -ne 1 -or $backup.appId -cne $product.appId -or
            $backup.version -notmatch '^\d+\.\d+\.\d+$' -or [version]$backup.version -gt [version]$product.version) {
            throw 'This application version cannot restore the selected backup.'
        }
        $payload = Join-Path $Stage 'data'
        $prefix = $payload + [IO.Path]::DirectorySeparatorChar
        foreach ($entry in $archive.Entries) {
            $name = $entry.FullName.Replace('\', '/')
            if ($name -ceq 'backup.json' -or $name -ceq 'data/') { continue }
            $parts = $name.TrimEnd('/') -split '/'
            if ($parts.Count -lt 2 -or $parts[0] -cne 'data' -or
                ($parts | Where-Object {
                    $_ -in @('', '.', '..', '.credentials.yaml', '.env', 'node_modules', 'cordis.yml') -or
                    $_ -match '[\\:<>"|?*\x00-\x1f]|[. ]$' -or $_ -match '^(CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9])(\.|$)'
                })) { throw "Invalid backup entry $($entry.FullName)." }
            $target = [IO.Path]::GetFullPath((Join-Path $Stage ($parts -join [IO.Path]::DirectorySeparatorChar)))
            if (-not $target.StartsWith($prefix, [StringComparison]::OrdinalIgnoreCase)) { throw 'Backup entry escaped its destination.' }
            if ($name.EndsWith('/')) { [IO.Directory]::CreateDirectory($target) | Out-Null }
            else {
                [IO.Directory]::CreateDirectory((Split-Path -Parent $target)) | Out-Null
                [IO.Compression.ZipFileExtensions]::ExtractToFile($entry, $target)
            }
        }
        if (-not [IO.Directory]::Exists((Join-Path $payload 'home'))) { throw 'The backup is missing its data directory.' }
    } finally { $archive.Dispose() }
}

function Set-ProductEnvironment {
    $env:DSH_HOME = Join-Path $DataRoot 'home'
    $env:DSH_AGENTS_HOME = Join-Path $DataRoot 'agents'
    $env:DSH_TELEMETRY_MODE = 'DISABLED'
    $profile = Join-Path $env:DSH_HOME ('profiles\' + $product.profile)
    [IO.Directory]::CreateDirectory($profile) | Out-Null
    foreach ($name in @('package.json', 'cordis.patch.yml')) {
        $target = Join-Path $profile $name
        if (-not [IO.File]::Exists($target)) {
            [IO.File]::Copy((Join-Path (Join-Path $PSScriptRoot 'profile') $name), $target)
        }
    }
    & $node (Join-Path $PSScriptRoot 'retire-theme.mjs') (Join-Path $profile 'cordis.patch.yml') (Join-Path $env:DSH_HOME 'cordis.patch.yml')
    if ($LASTEXITCODE -ne 0) { throw 'Could not remove the retired theme settings.' }
}

function Get-ProductUpdate {
    . (Join-Path $PSScriptRoot 'update-common.ps1')
    $channel = Get-Content -LiteralPath $Policy -Raw -Encoding utf8 | ConvertFrom-Json
    $feed = Get-ProductUpdateRelease $product $channel
    if (-not $feed) {
        Write-Output ('Current version ' + $product.version + ' is up to date.')
        return
    }
    $temp = Join-Path ([IO.Path]::GetTempPath()) ('EmbodiedWaveform-' + [Guid]::NewGuid() + '.exe')
    try {
        Save-ProductUpdateInstaller $feed $product $channel $temp
        $process = Start-Process -FilePath $temp -Wait -PassThru
        if ($process.ExitCode -ne 0) { throw "Installer returned exit code $($process.ExitCode)." }
    } finally { [IO.File]::Delete($temp) }
}

[IO.Directory]::CreateDirectory($dataParent) | Out-Null
try {
    $lease = [IO.File]::Open(($DataRoot + '.lock'), 'OpenOrCreate', 'ReadWrite', 'None')
} catch [IO.IOException] {
    throw 'Close the Embodied Waveform process and any active backup or restore before continuing.'
}

try {
    if ($Action -eq 'Update') { Get-ProductUpdate; exit 0 }
    if ($Action -in @('Launch', 'Probe')) {
        Set-ProductEnvironment
        $arguments = @($cli, '--profile', $product.profile)
        if ($Action -eq 'Probe') {
            $arguments += '--dump-config'
            $config = & $node @arguments
            if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }
            $body = $config -join [Environment]::NewLine
            if ($body -notmatch 'preset-embodied-waveform' -or $body -notmatch 'embodied-waveform-public-ui') {
                throw 'The installed product profile does not contain the expected bundle.'
            }
            Write-Output ('Profile ready: ' + $product.appId + ' ' + $product.version)
        } else {
            $arguments += @('--host', '127.0.0.1', '--port', [string]$Port)
            if ($NoOpen) { $arguments += '--no-open' }
            $workspace = Join-Path $DataRoot 'workspace'
            [IO.Directory]::CreateDirectory($workspace) | Out-Null
            Push-Location -LiteralPath $workspace
            try {
                & $node @arguments
                exit $LASTEXITCODE
            } finally { Pop-Location }
        }
        exit 0
    }

    if (-not $File) { throw 'Provide a ZIP path using -File.' }
    $File = [IO.Path]::GetFullPath($File)
    if ($File.StartsWith($DataRoot + [IO.Path]::DirectorySeparatorChar, [StringComparison]::OrdinalIgnoreCase)) {
        throw 'Keep the backup file outside the application data directory.'
    }
    Add-Type -AssemblyName System.IO.Compression.FileSystem
    $stage = Join-Path $dataParent ('ew-stage-' + [Guid]::NewGuid().ToString('N'))
    [IO.Directory]::CreateDirectory($stage) | Out-Null
    try {
        if ($Action -eq 'Backup') {
            if ([IO.File]::Exists($File)) { throw 'Choose a new backup filename.' }
            Copy-ProductData $DataRoot (Join-Path $stage 'data')
            $backup = [ordered]@{ schema = 1; appId = $product.appId; version = $product.version }
            [IO.File]::WriteAllText((Join-Path $stage 'backup.json'), ($backup | ConvertTo-Json))
            $partial = $File + '.' + [Guid]::NewGuid().ToString('N') + '.partial'
            try {
                [IO.Compression.ZipFile]::CreateFromDirectory($stage, $partial)
                [IO.File]::Move($partial, $File)
            } finally { [IO.File]::Delete($partial) }
            Write-Output $File
        } else {
            Expand-ProductBackup $File $stage
            $payload = Join-Path $stage 'data'
            foreach ($protected in @('.credentials.yaml', '.env')) {
                $credential = Join-Path $DataRoot "home\$protected"
                if ([IO.File]::Exists($credential)) {
                    if ((Get-Item -LiteralPath $credential -Force).Attributes -band [IO.FileAttributes]::ReparsePoint) {
                        throw 'Existing credentials must be kept in regular files.'
                    }
                    [IO.File]::Copy($credential, (Join-Path $payload "home\$protected"))
                }
            }
            $previous = $DataRoot + '.before-restore-' + [Guid]::NewGuid().ToString('N')
            $hadData = [IO.Directory]::Exists($DataRoot)
            if ($hadData) { [IO.Directory]::Move($DataRoot, $previous) }
            try { [IO.Directory]::Move($payload, $DataRoot) }
            catch {
                if ($hadData) { [IO.Directory]::Move($previous, $DataRoot) }
                throw
            }
            if ($hadData) { Write-Output ('Previous data retained at ' + $previous) }
            Write-Output ('Restored ' + $DataRoot)
        }
    } finally { [IO.Directory]::Delete($stage, $true) }
} finally { $lease.Dispose() }
