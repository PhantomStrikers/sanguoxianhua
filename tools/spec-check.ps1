# =====================================================================
# spec-check.ps1 - OpenSpec gate for agents / CI / hooks
#
# Wraps `openspec validate --all --json` and adds the checks the CLI does
# not do for you:
#   * a change cannot be archived while tasks.md still has "- [ ]" items
#   * tasks.md must exist for the change being archived
#
# Exit codes:
#   0  pass
#   1  violations (validation failure, unchecked tasks, missing artifacts)
#   2  tooling problem (openspec not found, project not initialized, bad args)
#
# Usage:
#   .\spec-check.ps1                                  audit every active change
#   .\spec-check.ps1 -Change add-login                archive gate for one change
#   .\spec-check.ps1 -Change add-login -Json          machine-readable result
#   .\spec-check.ps1 -All -Strict                     warnings become errors
#   .\spec-check.ps1 -ProjectPath D:\work\proj -Change x
#
# Flags:
#   -ProjectPath <path>   project root, default: current directory
#   -Change <id>          gate one change (archive mode); unchecked tasks are errors
#   -All                  audit all active changes (default when -Change is absent)
#   -Strict               treat WARN findings as errors
#   -Json                 print one JSON object on stdout, nothing else
#   -OpenSpecExe <path>   default: PATH, then %LOCALAPPDATA%\Programs\openspec
#   -MaxIssues <n>        how many messages per finding to inline (default 20)
# =====================================================================
[CmdletBinding()]
param(
    [string]$ProjectPath = '.',
    [string]$Change,
    [switch]$All,
    [switch]$Strict,
    [switch]$Json,
    [string]$OpenSpecExe,
    [int]$MaxIssues = 20
)

$ErrorActionPreference = 'Stop'

$findings = New-Object System.Collections.Generic.List[object]
$changeReports = New-Object System.Collections.Generic.List[object]
$script:exeVersion = ''

function New-Finding([string]$level, [string]$code, [string]$item, [string]$message) {
    if ($null -eq $message) { $message = '' }
    $message = ($message -replace '\s+', ' ').Trim()
    if ($message.Length -gt 320) { $message = $message.Substring(0, 320) + ' ...' }
    $findings.Add([pscustomobject]@{ level = $level; code = $code; item = $item; message = $message })
}

function Write-Result([int]$code) {
    $errors   = @($findings | Where-Object { $_.level -eq 'ERROR' })
    $warnings = @($findings | Where-Object { $_.level -eq 'WARN' })

    if ($Json) {
        $payload = [ordered]@{
            ok         = ($code -eq 0)
            exitCode   = $code
            mode       = $(if ($Change) { 'archive-gate' } else { 'audit' })
            project    = $script:projectRoot
            change     = $(if ($Change) { $Change } else { $null })
            openspec   = [ordered]@{ exe = $script:exePath; version = $script:exeVersion }
            summary    = [ordered]@{ errors = $errors.Count; warnings = $warnings.Count; changes = $changeReports.Count }
            findings   = $findings.ToArray()
            changes    = $changeReports.ToArray()
        }
        ($payload | ConvertTo-Json -Depth 8) | Write-Output
        exit $code
    }

    Write-Output ''
    Write-Output ("spec-check   openspec {0}" -f $script:exeVersion)
    Write-Output ("project      {0}" -f $script:projectRoot)
    if ($Change) { Write-Output ("mode         archive-gate ({0})" -f $Change) }
    else         { Write-Output 'mode         audit (all active changes)' }
    Write-Output ''

    foreach ($c in $changeReports) {
        $mark = $(if ($c.validate -eq 'passed') { 'OK  ' } else { 'FAIL' })
        $task = $(if ($null -eq $c.tasks) { 'tasks: n/a' } else { "tasks: {0}/{1}" -f $c.tasks.done, $c.tasks.total })
        Write-Output ("  [{0}] {1,-32} {2,-16} {3}" -f $mark, $c.id, $task, $c.validate)
    }
    if ($changeReports.Count -eq 0) { Write-Output '  (no active changes)' }
    Write-Output ''

    if ($findings.Count -eq 0) {
        Write-Output 'result: PASS'
        exit 0
    }
    foreach ($f in $findings) {
        Write-Output ("[{0}] {1,-12} {2,-28} {3}" -f $f.level, $f.code, $f.item, $f.message)
    }
    Write-Output ''
    Write-Output ("result: {0} ({1} errors, {2} warnings)" -f $(if ($code -eq 0) { 'PASS' } else { 'FAIL' }), $errors.Count, $warnings.Count)
    exit $code
}

function Stop-Tool([string]$msg) {
    if ($Json) {
        [ordered]@{
            ok       = $false
            exitCode = 2
            mode     = $(if ($Change) { 'archive-gate' } else { 'audit' })
            error    = $msg
            findings = @()
        } | ConvertTo-Json -Depth 5 | Write-Output
        exit 2
    }
    Write-Output ''
    Write-Output ("[TOOL] {0}" -f $msg)
    exit 2
}

# ---------------------------------------------------------------- resolve
if (-not (Test-Path -LiteralPath $ProjectPath)) { Stop-Tool "project path not found: $ProjectPath" }
$script:projectRoot = (Resolve-Path -LiteralPath $ProjectPath).Path

$openspecDir = Join-Path $script:projectRoot 'openspec'
if (-not (Test-Path -LiteralPath $openspecDir)) {
    Stop-Tool "no openspec/ in $($script:projectRoot). Run install-openspec.ps1 + init-project.ps1 first."
}

if (-not $OpenSpecExe) {
    $cmd = Get-Command openspec -ErrorAction SilentlyContinue
    if ($cmd) { $OpenSpecExe = $cmd.Source }
    elseif (Test-Path (Join-Path $env:LOCALAPPDATA 'Programs\openspec\openspec.exe')) {
        $OpenSpecExe = Join-Path $env:LOCALAPPDATA 'Programs\openspec\openspec.exe'
    }
    else { Stop-Tool 'openspec not found: put it on PATH, or pass -OpenSpecExe' }
}
if (-not (Test-Path -LiteralPath $OpenSpecExe)) { Stop-Tool "openspec not found: $OpenSpecExe" }
$script:exePath = $OpenSpecExe

$env:OPENSPEC_TELEMETRY       = '0'
$env:OPENSPEC_NO_UPDATE_CHECK = '1'

try { $script:exeVersion = (& $OpenSpecExe --version 2>$null | Select-Object -Last 1) } catch { $script:exeVersion = 'unknown' }
if (-not $script:exeVersion) { $script:exeVersion = 'unknown' }

# ------------------------------------------------------------ run a CLI
function Invoke-OpenSpec([string[]]$cliArgs) {
    $out = & $OpenSpecExe @cliArgs 2>$null | Out-String
    $code = $LASTEXITCODE
    # keep only the JSON body: drop ANSI, banners before the first { and text after the last }
    $clean = $out -replace "`e\[[0-9;]*m", ''
    $start = $clean.IndexOf('{')
    $end   = $clean.LastIndexOf('}')
    if ($start -ge 0 -and $end -gt $start) { $clean = $clean.Substring($start, $end - $start + 1) }
    $parsed = $null
    if ($start -ge 0) { try { $parsed = $clean | ConvertFrom-Json } catch { $parsed = $null } }
    [pscustomobject]@{ exit = $code; json = $parsed; raw = $out.Trim() }
}

# -------------------------------------------------------- tasks.md stats
function Get-TaskStats([string]$path) {
    $lines = Get-Content -LiteralPath $path -Encoding UTF8
    $inFence = $false
    $total = 0
    $done = 0
    $open = New-Object System.Collections.Generic.List[string]
    foreach ($line in $lines) {
        if ($line -match '^\s*(```|~~~)') { $inFence = -not $inFence; continue }
        if ($inFence) { continue }
        if ($line -match '^\s*[-*+]\s+\[([ xX])\]\s*(.*)$') {
            $total++
            if ($Matches[1] -eq ' ') { $open.Add($Matches[2].Trim()) } else { $done++ }
        }
    }
    [pscustomobject]@{ total = $total; done = $done; open = $open.ToArray() }
}

# ------------------------------------------------------------- changes
$changesDir = Join-Path $openspecDir 'changes'
$activeChanges = @()
if (Test-Path -LiteralPath $changesDir) {
    $activeChanges = @(Get-ChildItem -LiteralPath $changesDir -Directory -ErrorAction SilentlyContinue |
        Where-Object { $_.Name -ne 'archive' -and -not $_.Name.StartsWith('.') } |
        Select-Object -ExpandProperty Name | Sort-Object)
}

if ($Change -and ($activeChanges -notcontains $Change)) {
    $archived = Test-Path -LiteralPath (Join-Path $changesDir "archive\$Change")
    if ($archived) { Stop-Tool "change '$Change' is already archived (openspec/changes/archive/$Change)" }
    $known = $(if ($activeChanges.Count) { $activeChanges -join ', ' } else { 'none' })
    Stop-Tool "change '$Change' not found. Active changes: $known"
}

$targets = @()
if ($Change) { $targets = @($Change) }
elseif ($All -or -not $Change) { $targets = $activeChanges }

# ------------------------------------------------------------- validate
# openspec resolves its root from the working directory: always run inside the project.
$validateMap = @{}
Push-Location $script:projectRoot
try {
    if ($Change) { $val = Invoke-OpenSpec @('validate', $Change, '--json', '--no-interactive') }
    else         { $val = Invoke-OpenSpec @('validate', '--all', '--json', '--no-interactive') }
}
finally { Pop-Location }

$itemCount = 0
if ($val.json -and $val.json.items) {
    foreach ($item in $val.json.items) { $validateMap[[string]$item.id] = $item; $itemCount++ }
}
if (-not $val.json) {
    New-Finding 'ERROR' 'VALIDATE' $(if ($Change) { $Change } else { '(all)' }) ("openspec validate returned no JSON (exit {0}): {1}" -f $val.exit, ($val.raw -split "`n" | Select-Object -First 1))
}
elseif ($itemCount -eq 0 -and $targets.Count -gt 0) {
    $first = ($val.raw -split "`n" | Where-Object { $_.Trim() } | Select-Object -First 1)
    New-Finding 'ERROR' 'VALIDATE' $(if ($Change) { $Change } else { '(all)' }) ("openspec validate reported no items (exit {0}): {1}" -f $val.exit, $first)
}

# ---------------------------------------------------------------- checks
foreach ($id in $targets) {
    $changeDir = Join-Path $changesDir $id
    $validateState = 'passed'
    $item = $validateMap[$id]

    if ($item) {
        if (-not $item.valid) {
            $validateState = 'failed'
            $msgs = @($item.issues | Where-Object { $_.level -eq 'ERROR' } | ForEach-Object { $_.message })
            if ($msgs.Count -eq 0) { $msgs = @('validation failed') }
            $shown = $msgs | Select-Object -First $MaxIssues
            New-Finding 'ERROR' 'VALIDATE' $id ($shown -join ' | ')
            if ($msgs.Count -gt $shown.Count) {
                New-Finding 'ERROR' 'VALIDATE' $id ("... and {0} more issue(s)" -f ($msgs.Count - $shown.Count))
            }
        }
    }
    elseif ($itemCount -gt 0) {
        $validateState = 'missing'
        New-Finding 'ERROR' 'VALIDATE' $id 'openspec validate reported nothing for this change'
    }
    else {
        $validateState = 'unknown'
    }

    # tasks.md
    $tasksPath = Join-Path $changeDir 'tasks.md'
    $stats = $null
    $level = $(if ($Change) { 'ERROR' } else { 'WARN' })
    if (-not (Test-Path -LiteralPath $tasksPath)) {
        New-Finding $level 'TASKS_MISSING' $id 'tasks.md is missing'
    }
    else {
        $stats = Get-TaskStats $tasksPath
        if ($stats.total -eq 0) {
            New-Finding $level 'TASKS_EMPTY' $id 'tasks.md has no "- [ ]" checklist items'
        }
        elseif ($stats.open.Count -gt 0) {
            $shown = $stats.open | Select-Object -First $MaxIssues
            $more = ''
            if ($stats.open.Count -gt $shown.Count) { $more = " ... (+$($stats.open.Count - $shown.Count) more)" }
            New-Finding $level 'TASKS_OPEN' $id ("{0}/{1} unchecked: {2}{3}" -f $stats.open.Count, $stats.total, ($shown -join '; '), $more)
        }
    }

    $changeReports.Add([pscustomobject]@{
        id       = $id
        path     = $changeDir
        validate = $validateState
        tasks    = $stats
    })
}

# ------------------------------------------------------------------ exit
$errorCount = @($findings | Where-Object { $_.level -eq 'ERROR' }).Count
$warnCount  = @($findings | Where-Object { $_.level -eq 'WARN' }).Count

$code = 0
if ($errorCount -gt 0) { $code = 1 }
elseif ($Strict -and $warnCount -gt 0) { $code = 1 }

Write-Result $code
