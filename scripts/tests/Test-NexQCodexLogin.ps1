#Requires -Version 5.1
# Opt-in integration test. Use an app data directory with a signed-in
# codex-nexq profile and a disposable empty directory on the same machine.
[CmdletBinding()]
param(
    [Parameter(Mandatory = $true)] [string] $DataDirectory,
    [Parameter(Mandatory = $true)] [string] $EmptyHome
)

$ErrorActionPreference = 'Stop'
$check = Join-Path (Split-Path -Parent $PSScriptRoot) 'Test-NexQCodexLogin.ps1'
$isolated = Join-Path $DataDirectory 'codex-nexq'
if (-not (Test-Path -LiteralPath $isolated -PathType Container) -or
    -not (Test-Path -LiteralPath $EmptyHome -PathType Container) -or
    (Get-ChildItem -LiteralPath $EmptyHome -Force)) { throw 'Check test directories' }

$original = $env:CODEX_HOME
try {
    $cfg = @{ cliAgentConfigs = @{ codex_cli = @{ isolated_profile = $true } } }
    $env:CODEX_HOME = $EmptyHome
    if (-not (& $check -Config $cfg -DataDirectory $DataDirectory)) { throw 'Isolated login not detected' }
    if ($env:CODEX_HOME -ne $EmptyHome) { throw 'Isolated home leaked to caller' }
    $cfg.cliAgentConfigs.codex_cli.isolated_profile = $false
    if (& $check -Config $cfg -DataDirectory $DataDirectory) { throw 'Unexpected isolated login' }
    $env:CODEX_HOME = $isolated
    if (-not (& $check -Config $cfg -DataDirectory $EmptyHome)) { throw 'Inherited login not detected' }
    $cfg.cliAgentConfigs.codex_cli.isolated_profile = $true
    if (& $check -Config $cfg -DataDirectory $EmptyHome) { throw 'Unexpected fallback' }
    if ($env:CODEX_HOME -ne $isolated) { throw 'Inherited home was changed' }
} finally {
    $env:CODEX_HOME = $original
}
