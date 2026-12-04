@echo off
setlocal DisableDelayedExpansion
set "WHACK_PACK_CONFIG=sdk.config.json"
set "WHACK_PACK_SOURCE=dist"
set "WHACK_PACK_TEST_ARCHIVE=release\Game-test.zip"
set "WHACK_PACK_ARCHIVE=release\Game.zip"

set "WHACK_PACK_SELF=%~f0"
set "result=1"
pushd "%~dp0" || goto end

rem For a project that needs a build, uncomment or replace the next line.
rem call npm.cmd run build || goto done

"%SystemRoot%\System32\WindowsPowerShell\v1.0\powershell.exe" -NoLogo -NoProfile -NonInteractive -Command "$parts = [IO.File]::ReadAllText($env:WHACK_PACK_SELF) -split '(?m)^:PACK_SCRIPT\r?$', 2; & ([scriptblock]::Create($parts[1]))"
set "result=%errorlevel%"

:done
popd
:end
if /i not "%~1"=="--no-pause" pause
exit /b %result%

:PACK_SCRIPT
$ErrorActionPreference = 'Stop'

function Publish-File([string] $pending, [string] $destination) {
    if ([IO.File]::Exists($destination)) {
        [IO.File]::Replace($pending, $destination, [NullString]::Value)
    } else {
        [IO.File]::Move($pending, $destination)
    }
}

try {
    $configPath = $ExecutionContext.SessionState.Path.GetUnresolvedProviderPathFromPSPath($env:WHACK_PACK_CONFIG)
    $source = $ExecutionContext.SessionState.Path.GetUnresolvedProviderPathFromPSPath($env:WHACK_PACK_SOURCE)
    $packages = @(
        @{
            archive = $env:WHACK_PACK_TEST_ARCHIVE
            api = 'https://api-test.whackgroup.com'
            wim = 'wss://api-test.whackgroup.com/im/ws'
            debugEnabled = $true
            includeAnalytics = $false
        }
        @{
            archive = $env:WHACK_PACK_ARCHIVE
            api = 'https://api.whackgroup.com'
            wim = 'wss://api.whackgroup.com/ws'
            debugEnabled = $false
            includeAnalytics = $true
        }
    )
    $indexPath = Join-Path $source 'index.html'
    if (-not [IO.File]::Exists($indexPath)) {
        throw "The release directory must contain index.html: $source"
    }
    $prefix = $source.TrimEnd([char]'\') + '\'
    foreach ($package in $packages) {
        $archive = $ExecutionContext.SessionState.Path.GetUnresolvedProviderPathFromPSPath($package.archive)
        if ([IO.Path]::GetExtension($archive) -ne '.zip' -or
            $archive.StartsWith($prefix, [StringComparison]::OrdinalIgnoreCase)) {
            throw "The output must be a .zip file outside the release directory: $archive"
        }
        if ([IO.Directory]::Exists($archive)) {
            throw "A directory is blocking the output ZIP: $archive"
        }
        $package.archive = $archive
    }
    if ($packages[0].archive -eq $packages[1].archive) {
        throw 'The test and production ZIP paths must be distinct.'
    }

    $rawConfig = Get-Content -LiteralPath $configPath -Raw -Encoding UTF8
    $config = $rawConfig | ConvertFrom-Json
    if ($config -isnot [PSCustomObject] -or -not $rawConfig.TrimStart().StartsWith('{')) {
        throw "The SDK configuration must be a JSON object: $configPath"
    }
    $version = '1.00'
    if ($null -ne $config.PSObject.Properties['version']) {
        $version = $config.version
    }
    if ($version -isnot [string] -or [string]::IsNullOrWhiteSpace($version)) {
        throw "Set a non-empty version string in $configPath"
    }
    $versionJson = (ConvertTo-Json -InputObject @{ version = $version.Trim() } -Compress) + [Environment]::NewLine

    Add-Type -AssemblyName 'System.IO.Compression', 'System.IO.Compression.FileSystem'
    $versionFile = Join-Path $source 'version.json'
    $stamp = [Guid]::NewGuid().ToString('N')
    $pendingVersion = "$versionFile.$stamp.tmp"
    $utf8 = [Text.UTF8Encoding]::new($false)
    $reader = [IO.StreamReader]::new($indexPath, $utf8)
    try {
        $indexHtml = $reader.ReadToEnd()
        $indexEncoding = $reader.CurrentEncoding
    } finally {
        $reader.Dispose()
    }
    $analyticsUrl = 'https://h5-app.whackgroup.com/games/baidu.total.js'
    $analyticsTag = '<script src="' + $analyticsUrl + '"></script>'
    $analyticsPattern = [regex]::new(
        ('(?is)<!--.*?-->|<script(?=\s)(?:[^"''>]|"[^"]*"|''[^'']*'')*?\s+src\s*=\s*(?:"{0}"|''{0}''|{0}(?=[\s>]))[^>]*>\s*</script\s*>' -f
            [regex]::Escape($analyticsUrl)))
    $testHtml = $analyticsPattern.Replace($indexHtml, {
        param($match)
        if ($match.Value.StartsWith('<!--')) { return $match.Value }
        return ''
    })
    $closingTags = [regex]::Match($testHtml, '(?i)</body\s*>\s*(?:</html\s*>\s*)?\z|</html\s*>\s*\z')
    $insertionPoint = $testHtml.Length
    if ($closingTags.Success) { $insertionPoint = $closingTags.Index }
    $productionHtml = $testHtml.Insert($insertionPoint, $analyticsTag)

    $files = Get-ChildItem -LiteralPath $source -Recurse -File -Force | ForEach-Object {
        $entry = $_.FullName.Substring($prefix.Length).Replace('\', '/')
        @{ file = $_.FullName; entry = $entry }
    }

    try {
        foreach ($package in $packages) {
            [void][IO.Directory]::CreateDirectory([IO.Path]::GetDirectoryName($package.archive))
            $package.pending = "$($package.archive).$stamp.tmp"
            $config | Add-Member -NotePropertyName 'roomApiBaseUrl' -NotePropertyValue $package.api -Force
            $config | Add-Member -NotePropertyName 'roomWsUrl' -NotePropertyValue $package.wim -Force
            $config | Add-Member -NotePropertyName 'debugEnabled' -NotePropertyValue $package.debugEnabled -Force
            $configJson = (ConvertTo-Json -InputObject $config -Depth 100 -Compress) + [Environment]::NewLine
            $contents = @{ 'version.json' = $versionJson; 'sdk.config.json' = $configJson }
            $packageHtml = $testHtml
            if ($package.includeAnalytics) { $packageHtml = $productionHtml }
            if ($packageHtml -cne $indexHtml) { $contents['index.html'] = $packageHtml }
            $zip = [IO.Compression.ZipFile]::Open($package.pending, [IO.Compression.ZipArchiveMode]::Create)
            try {
                foreach ($file in $files) {
                    if (-not $contents.ContainsKey($file.entry)) {
                        [void][IO.Compression.ZipFileExtensions]::CreateEntryFromFile(
                            $zip, $file.file, $file.entry, [IO.Compression.CompressionLevel]::Optimal)
                    }
                }
                foreach ($entry in $contents.Keys) {
                    $encoding = $utf8
                    if ($entry -eq 'index.html') { $encoding = $indexEncoding }
                    $writer = [IO.StreamWriter]::new($zip.CreateEntry($entry).Open(), $encoding)
                    try { $writer.Write($contents[$entry]) } finally { $writer.Dispose() }
                }
            } finally {
                $zip.Dispose()
            }
        }
        [IO.File]::WriteAllText($pendingVersion, $versionJson, $utf8)
        Publish-File $pendingVersion $versionFile
        foreach ($package in $packages) {
            Publish-File $package.pending $package.archive
        }
    } finally {
        foreach ($package in $packages) {
            if ($package.pending) { [IO.File]::Delete($package.pending) }
        }
        [IO.File]::Delete($pendingVersion)
    }
    Write-Output "Version $($version.Trim())"
    foreach ($package in $packages) {
        Write-Output "Package ready at $($package.archive) ($($package.api))"
    }
} catch {
    [Console]::Error.WriteLine("Packaging failed: $($_.Exception.Message)")
    exit 1
}
