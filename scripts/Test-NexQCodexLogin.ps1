#Requires -Version 5.1
# Shared by the Windows launcher and diagnostics. Check only the profile the
# next NexQ process will use. Never pass the temporary home to NexQ itself.
[CmdletBinding()]
param(
    [Parameter(Mandatory = $true)] [object] $Config,
    [Parameter(Mandatory = $true)] [string] $DataDirectory
)

$ErrorActionPreference = 'Stop'
$cli = Get-Command codex.exe -CommandType Application -ErrorAction Stop | Select-Object -First 1
$previousHome = $env:CODEX_HOME
try {
    if ($Config.cliAgentConfigs.codex_cli.isolated_profile -eq $true) {
        $homePath = Join-Path $DataDirectory 'codex-nexq'
        if (-not (Test-Path -LiteralPath $homePath -PathType Container)) { return $false }
        $env:CODEX_HOME = $homePath
    }
    # login status can write its successful status on stderr in Windows PowerShell.
    $ErrorActionPreference = 'Continue'
    $status = & $cli.Source login status 2>&1 | Out-String
    return ($LASTEXITCODE -eq 0 -and $status -match 'Logged in using ChatGPT')
} finally {
    $env:CODEX_HOME = $previousHome
}
