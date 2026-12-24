# Verifies the expected PrintFlow M0 monorepo structure.
Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'

$repoRoot = Split-Path -Parent $PSScriptRoot

$requiredPaths = @(
    'package.json',
    'tsconfig.base.json',
    '.gitignore',
    '.editorconfig',
    '.env.example',
    'README.md',
    'LICENSE',
    'packages/shared/package.json',
    'packages/shared/tsconfig.json',
    'packages/shared/src/index.ts',
    'packages/shared/src/constants/index.ts',
    'packages/shared/src/schemas/index.ts',
    'packages/shared/src/types/index.ts',
    'apps/student-web/package.json',
    'workers/api/package.json',
    'agent/printflow-agent/requirements.txt',
    'hardware/locker-controller/platformio.ini',
    'docs/ARCHITECTURE.md',
    'docs/DATABASE.md',
    'docs/API.md',
    'docs/SECURITY.md',
    'docs/HARDWARE.md',
    'docs/PRINTING_WORKFLOW.md',
    'docs/PAYMENT_WORKFLOW.md',
    'docs/COLLECTION_WORKFLOW.md',
    'docs/DEVELOPMENT_ROADMAP.md',
    'docs/SETUP.md'
)

$missing = @()
foreach ($relative in $requiredPaths) {
    $fullPath = Join-Path $repoRoot $relative
    if (-not (Test-Path -LiteralPath $fullPath)) {
        $missing += $relative
    }
}

if ($missing.Count -gt 0) {
    Write-Error ("Missing required PrintFlow paths:`n - " + ($missing -join "`n - "))
    exit 1
}

Write-Host "PrintFlow M0 structure check passed ($($requiredPaths.Count) paths verified)."
exit 0
