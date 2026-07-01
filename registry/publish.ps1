# Publish the built VSIX to the self-hosted Open VSX registry.
#
# Prereqs:
#   npm install -g ovsx
#   docker compose -f registry/docker-compose.yml up -d
#   A namespace + personal access token created in the web UI (openvsx.wolkie.homes).
#
# Usage (from repo root):
#   $env:OVSX_REGISTRY_URL="https://openvsx.wolkie.homes"
#   $env:OVSX_TOKEN="<your-access-token>"
#   ./registry/publish.ps1
#
# Or pass overrides:
#   ./registry/publish.ps1 -RegistryUrl https://openvsx.wolkie.homes -Token ovs-xxxx

[CmdletBinding()]
param(
    [string]$RegistryUrl = $env:OVSX_REGISTRY_URL,
    [string]$Token = $env:OVSX_TOKEN,
    [string]$Vsix = (Join-Path $PSScriptRoot "..\extension\ollama-gitlab-web-ide-0.0.1.vsix")
)

if (-not $RegistryUrl) { $RegistryUrl = "https://openvsx.wolkie.homes" }
if (-not $Token) {
    Write-Error "OVSX_TOKEN is required. Create a token in the Open VSX web UI."
    exit 1
}

$vsixPath = (Resolve-Path $Vsix -ErrorAction SilentlyContinue)
if (-not $vsixPath) {
    Write-Error "VSIX not found at $Vsix. Run 'npm run package' in extension/ first."
    exit 1
}

Write-Host "Publishing $vsixPath to $RegistryUrl"
ovsx publish $vsixPath --registryUrl $RegistryUrl --pat $Token
if ($LASTEXITCODE -eq 0) {
    Write-Host "Published successfully."
} else {
    Write-Error "Publish failed."
    exit $LASTEXITCODE
}