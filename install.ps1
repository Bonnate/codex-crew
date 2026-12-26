$ErrorActionPreference = 'Stop'
$base = if ($env:CLAUDE_CONFIG_DIR) { $env:CLAUDE_CONFIG_DIR } else { Join-Path $HOME '.claude' }
$dest = Join-Path $base 'skills\codex-crew'
New-Item -ItemType Directory -Force $dest | Out-Null
Copy-Item -Recurse -Force (Join-Path $PSScriptRoot 'skills\codex-crew\*') $dest
Write-Host "installed to $dest"
node (Join-Path $dest 'scripts\codex-crew.mjs') doctor
