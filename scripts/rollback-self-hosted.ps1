param(
    [switch]$Apply,
    [string]$PatchPath = ""
)

$ErrorActionPreference = "Stop"
$repositoryRoot = [System.IO.Path]::GetFullPath((Join-Path $PSScriptRoot ".."))

if (-not $PatchPath) {
    $PatchPath = Join-Path $repositoryRoot "artifacts\self-hosted.patch"
}
$resolvedPatch = [System.IO.Path]::GetFullPath($PatchPath)

if (-not (Test-Path -LiteralPath $resolvedPatch)) {
    throw "Patch file not found: $resolvedPatch"
}

Push-Location $repositoryRoot
try {
    & git apply --check --reverse --binary -- $resolvedPatch
    if ($LASTEXITCODE -ne 0) {
        throw "Rollback check failed with exit code $LASTEXITCODE"
    }

    if ($Apply) {
        & git apply --reverse --binary -- $resolvedPatch
        if ($LASTEXITCODE -ne 0) {
            throw "Rollback failed with exit code $LASTEXITCODE"
        }
        Write-Output "ROLLBACK_APPLIED=$repositoryRoot"
    }
    else {
        Write-Output "ROLLBACK_CHECK=PASS"
        Write-Output "Run with -Apply to reverse the self-hosted changes."
    }
}
finally {
    Pop-Location
}
