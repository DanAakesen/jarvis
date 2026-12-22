# Export the two immutable source trees without changing the checkout or installing anything.
param(
    [Parameter(Mandatory)][string]$WindowsRevision,
    # The reviewed contracts package. Pass another commit only to build against an explicitly verified backend revision.
    [string]$ContractsRevision = 'a41a8ce881db3f83c967932479ddd93a71d0dc93'
)
$ErrorActionPreference = 'Stop'
$root = Resolve-Path (Join-Path $PSScriptRoot '../../..')
$contracts = git -C $root rev-parse --verify --end-of-options "$ContractsRevision^{commit}"
if ($LASTEXITCODE -ne 0) { throw 'Unknown contracts revision.' }
$client = git -C $root rev-parse --verify --end-of-options "$WindowsRevision^{commit}"
if ($LASTEXITCODE -ne 0) { throw 'Unknown Windows revision.' }
$stage = [IO.Directory]::CreateTempSubdirectory('jarvis-windows-v2-').FullName
function Export-JarvisSource([string]$Revision, [string]$Source) {
    $archive = Join-Path $stage "$Revision.zip"
    git -C $root archive --format=zip --output=$archive $Revision -- $Source
    if ($LASTEXITCODE -ne 0) { throw "Cannot export $Source at $Revision." }
    [IO.Compression.ZipFile]::ExtractToDirectory($archive, $stage)
    Remove-Item -LiteralPath $archive
}
Export-JarvisSource $client 'apps/windows'
Export-JarvisSource $contracts 'packages/contracts'
@("apps/windows $client", "packages/contracts $contracts") | Set-Content -LiteralPath (Join-Path $stage 'sources.txt')
Write-Output $stage
