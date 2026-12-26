$root = $PSScriptRoot
# Use the same local runner as F5 when this workspace has one. Sending
# keystrokes can trigger another VS Code window or a different build task.
$workspaceRunner = Join-Path $root ".vscode\Run-ViRead.ps1"
if ($env:TERM_PROGRAM -eq "vscode" -and (Test-Path -LiteralPath $workspaceRunner -PathType Leaf)) {
    & $workspaceRunner
    exit $LASTEXITCODE
}
$workspaceParent = Split-Path -Parent $root
$voiceWorkerScript = Join-Path $root "scripts\windows\Start-ViReadVoiceWorker.ps1"
$voiceRuntimeDir = if ($env:VIREAD_VOICE_RUNTIME_DIR) { $env:VIREAD_VOICE_RUNTIME_DIR } elseif ($env:VIREAD_VOICE_RUNTIME_ROOT) { $env:VIREAD_VOICE_RUNTIME_ROOT } else { Join-Path $workspaceParent "tools\voice-runtime" }
$voiceWorkerPy = Join-Path $voiceRuntimeDir ".venv\Scripts\python.exe"
if ((Test-Path $voiceWorkerScript) -and (Test-Path $voiceWorkerPy)) {
    Write-Host "Dang kiem tra / khoi dong Local Voice Worker (127.0.0.1:8010)..."
    & $voiceWorkerScript -VoiceRuntimeDir $voiceRuntimeDir -ReplaceIncompatibleWorker
}
if ($env:TERM_PROGRAM -eq "vscode") {
    Start-Sleep -Milliseconds 150
    (New-Object -ComObject WScript.Shell).SendKeys("^+b")
    Write-Host "Dang chia doi Terminal trong VS Code cho Backend (8000) & Frontend (3000)..."
} else {
    $pyCandidates = @(
        (Join-Path $root "backend\.venv\Scripts\python.exe"),
        (Join-Path $root ".venv\Scripts\python.exe"),
        (Join-Path $workspaceParent ".venv\Scripts\python.exe")
    )
    $bePython = $pyCandidates | Where-Object { Test-Path -LiteralPath $_ } | Select-Object -First 1
    if (-not $bePython) { $bePython = "python" }
    $beCmd = "& '$bePython' -m uvicorn app.sever:app --host 127.0.0.1 --port 8000 --reload"
    $feCmd = "npm run dev"
    Start-Process powershell -ArgumentList "-NoExit", "-Command", "`$Host.UI.RawUI.WindowTitle = 'ViRead Backend (8000)'; Set-Location '$root\backend'; $beCmd"
    Start-Process powershell -ArgumentList "-NoExit", "-Command", "`$Host.UI.RawUI.WindowTitle = 'ViRead Frontend (3000)'; Set-Location '$root\frontend'; $feCmd"
    Write-Host "Da khoi dong Local Voice Worker (8010), Backend (8000) & Frontend (3000)!"
}
