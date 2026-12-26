# Run once, outside a meeting. Normal recognition never installs or downloads files.
[CmdletBinding()]
param(
    [Parameter(Mandatory)][string] $Root,
    [string] $Python = "python.exe",
    [switch] $VerifyOnly
)

$ErrorActionPreference = "Stop"
$Root = [IO.Path]::GetFullPath($Root)
$Worker = Join-Path $PSScriptRoot "../src-tauri/src/stt/gigaam_cuda.py"
$Venv = Join-Path $Root "venv"
$Runtime = Join-Path $Venv "Scripts/python.exe"
$Models = Join-Path $Root "models"
$Revision = "323ca6982c2238f9a7dd728e769dce09e1bcb908"

function Invoke-CudaPython {
    & $Runtime -I -B -X utf8 @args
    if ($LASTEXITCODE) { throw "CUDA setup failed ($LASTEXITCODE)" }
}

if (!$VerifyOnly) {
    if (!(Test-Path -LiteralPath $Runtime)) {
        if (Test-Path -LiteralPath $Venv) { throw "Incomplete environment already exists at $Venv" }
        & $Python -I -B -c "import sys; assert sys.version_info[:2] == (3, 12), 'Use Python 3.12 x64'"
        if ($LASTEXITCODE) { throw "Python 3.12 x64 required" }
        # Reuse an existing matching CUDA PyTorch. Packages are installed only into the venv.
        $InstalledTorch = & $Python -I -B -c "import importlib.metadata as m; print(next((p.version for p in m.distributions(name='torch')), ''))"
        $Options = @()
        if ($InstalledTorch -eq '2.11.0+cu128') { $Options += "--system-site-packages" }
        & $Python -I -B -m venv @Options $Venv
        if ($LASTEXITCODE) { throw "Could not create $Venv" }
    }
    Invoke-CudaPython -m pip install --index-url https://download.pytorch.org/whl/cu128 "torch==2.11.0+cu128" "torchaudio==2.11.0+cu128"
    Invoke-CudaPython -m pip install "gigaam @ git+https://github.com/salute-developers/GigaAM.git@$Revision" "cffi>=1.17"
    Invoke-CudaPython $Worker --install $Models
}

# Exercise the exact IPC startup path, both encoders, tokenizers and SHA-256 checks.
foreach ($Model in @("v4", "multilingual_v2")) {
    $Ready = $null | & $Runtime -I -B -X utf8 $Worker $Models $Model 320 ru
    if ($LASTEXITCODE -or $Ready -ne '"ready"') { throw "CUDA self-test failed for $Model" }
    Write-Output "Ready on CUDA ($Model)"
}
