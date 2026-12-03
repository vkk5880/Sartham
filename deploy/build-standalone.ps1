<#
.SYNOPSIS
Off-box build helper: license check, CMS build, standalone package, optional runtime image.

.DESCRIPTION
Mirrors deploy/build-standalone.sh. Exit codes: 0 success, 2 usage error, otherwise the exit
code of the failing step. With -BuildImage and no -ArtifactUrl the placeholder
https://artifacts.example.com/rev_<N>.tar.gz is used and the output is not deployable.
Refuses to run when the current directory or CMS_DATA_DIR is under /var/cms.
#>
[CmdletBinding()]
param(
  [string]$Revision = '',
  [string]$MigrationMode = 'none',
  [string]$ArtifactUrl = '',
  [string]$OutDir = 'dist/release',
  [string]$ImageTag = '',
  [switch]$SkipBuild,
  [switch]$SkipLicenseCheck,
  [switch]$BuildImage,
  [switch]$Help
)

$ErrorActionPreference = 'Stop'

function Show-Usage {
  @'
Usage: deploy/build-standalone.ps1 -Revision <N> [options]

  -Revision <N>          Release revision, positive integer (required)
  -MigrationMode <mode>  none | expand_safe | exclusive_lock (default: none)
  -ArtifactUrl <url>     Public https URL of rev_<N>.tar.gz (required unless -BuildImage)
  -OutDir <path>         Output directory (default: dist/release)
  -ImageTag <tag>        Image tag for -BuildImage (default: sartham/cms-runtime:rev_<N>)
  -SkipBuild             Skip "pnpm --filter cms build"
  -SkipLicenseCheck      Skip the theme license check
  -BuildImage            Also run docker build -f deploy/Dockerfile.runtime
  -Help                  Show this help

Exit codes: 0 success, 2 usage error, otherwise the exit code of the failing step.
'@
}

function Exit-Usage([string]$Message) {
  [Console]::Error.WriteLine("build-standalone: $Message")
  [Console]::Error.WriteLine('Run with -Help for usage.')
  exit 2
}

function Test-UnderVarCms([string]$Path) {
  if ([string]::IsNullOrEmpty($Path)) { return $false }
  $p = $Path.Replace('\', '/')
  return ($p -eq '/var/cms') -or $p.StartsWith('/var/cms/')
}

function Invoke-Step([string]$Name, [scriptblock]$Command) {
  Write-Host "==> $Name"
  & $Command
  if ($LASTEXITCODE -ne 0) {
    $code = $LASTEXITCODE
    [Console]::Error.WriteLine("build-standalone: step `"$Name`" failed with exit code $code")
    exit $code
  }
}

if ($Help) {
  Show-Usage
  exit 0
}

if ([string]::IsNullOrEmpty($Revision)) { Exit-Usage '-Revision is required' }
if ($Revision -notmatch '^[1-9][0-9]*$') { Exit-Usage '-Revision must be a positive integer without leading zeros' }
if (@('none', 'expand_safe', 'exclusive_lock') -cnotcontains $MigrationMode) {
  Exit-Usage '-MigrationMode must be none, expand_safe or exclusive_lock'
}
if ([string]::IsNullOrEmpty($OutDir)) { Exit-Usage '-OutDir must not be empty' }

if ([string]::IsNullOrEmpty($ArtifactUrl)) {
  if ($BuildImage) {
    $ArtifactUrl = "https://artifacts.example.com/rev_$Revision.tar.gz"
    [Console]::Error.WriteLine("build-standalone: no -ArtifactUrl, using placeholder $ArtifactUrl (not deployable)")
  } else {
    Exit-Usage '-ArtifactUrl is required unless -BuildImage is set'
  }
}

if ([string]::IsNullOrEmpty($ImageTag)) { $ImageTag = "sartham/cms-runtime:rev_$Revision" }

$repoRoot = (Resolve-Path (Join-Path $PSScriptRoot '..')).Path
if ((Test-UnderVarCms (Get-Location).Path) -or (Test-UnderVarCms $env:CMS_DATA_DIR) -or (Test-UnderVarCms $repoRoot)) {
  [Console]::Error.WriteLine('build-standalone: refusing to run under /var/cms (production data). Build off-box.')
  exit 2
}

# Repo-relative output directory with forward slashes (docker build context).
$outRel = $OutDir
if ([System.IO.Path]::IsPathRooted($OutDir)) {
  $full = [System.IO.Path]::GetFullPath($OutDir)
  $rootPrefix = $repoRoot.TrimEnd('\', '/') + [System.IO.Path]::DirectorySeparatorChar
  if ($full.StartsWith($rootPrefix, [System.StringComparison]::OrdinalIgnoreCase)) {
    $outRel = $full.Substring($rootPrefix.Length)
  } elseif ($BuildImage) {
    Exit-Usage '-OutDir must be inside the repository when -BuildImage is used'
  }
}
$outRel = $outRel.Replace('\', '/')
if ($BuildImage -and (($outRel -split '/') -contains '..')) {
  Exit-Usage '-OutDir must be inside the repository when -BuildImage is used'
}
$tarball = $outRel.TrimEnd('/') + "/rev_$Revision.tar.gz"

Push-Location $repoRoot
try {
  if (-not $SkipLicenseCheck) {
    Invoke-Step 'license check' { pnpm tsx scripts/check-theme-licenses.ts }
  }

  if (-not $SkipBuild) {
    Invoke-Step 'cms build' { pnpm --filter cms build }
  }

  Invoke-Step 'package standalone' {
    pnpm tsx scripts/package-standalone.ts --revision $Revision --artifact-url $ArtifactUrl --migration-mode $MigrationMode --out-dir $outRel
  }

  if ($BuildImage) {
    Invoke-Step 'docker build' {
      docker build -f deploy/Dockerfile.runtime --build-arg "RELEASE_TARBALL=$tarball" -t $ImageTag .
    }
  }

  Write-Host "build-standalone: done (revision $Revision, output $outRel)"
} finally {
  Pop-Location
}
