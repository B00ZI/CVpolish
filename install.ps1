param([switch]$NoPrompt)

$ErrorActionPreference = "Stop"
$root = $PSScriptRoot
Set-Location -LiteralPath $root

function Info($message) { Write-Host $message }
function Warn($message) { Write-Host $message -ForegroundColor Yellow }
function Die($message) {
    Write-Host "`n$message" -ForegroundColor Red
    exit 1
}

function Convert-SecureString($secure) {
    $ptr = [Runtime.InteropServices.Marshal]::SecureStringToBSTR($secure)
    try {
        return [Runtime.InteropServices.Marshal]::PtrToStringBSTR($ptr)
    } finally {
        [Runtime.InteropServices.Marshal]::ZeroFreeBSTR($ptr)
    }
}

function Read-Key($label, $prompt) {
    $secure = Read-Host -AsSecureString $prompt
    $value = (Convert-SecureString $secure).Trim()
    if ($value -match '[\s#"]') {
        Die "$label cannot contain spaces, quotes or #."
    }
    return $value
}

function Wait-Url($url, $label, [int]$timeout = 180) {
    $deadline = (Get-Date).AddSeconds($timeout)
    while ((Get-Date) -lt $deadline) {
        try {
            $response = Invoke-WebRequest -Uri $url -UseBasicParsing -TimeoutSec 5
            if ($response.StatusCode -ge 200 -and $response.StatusCode -lt 400) {
                Info "$label ready"
                return $true
            }
        } catch {
            # service still starting
        }
        Start-Sleep -Seconds 3
    }
    Warn "$label did not become ready in $timeout seconds."
    return $false
}

foreach ($required in @("docker-compose.yml", ".env.example", "backend\Dockerfile", "frontend\Dockerfile")) {
    if (-not (Test-Path -LiteralPath (Join-Path $root $required))) {
        Die "Missing $required - run this from the CVPolish repo root."
    }
}

if (-not (Get-Command docker -ErrorAction SilentlyContinue)) {
    Die "Docker not found. Install Docker Desktop, then run install.cmd again."
}
& docker info *> $null
if ($LASTEXITCODE -ne 0) {
    Die "Docker is installed but not running. Start Docker Desktop, then run install.cmd again."
}
& docker compose version *> $null
if ($LASTEXITCODE -ne 0) {
    Die "Docker Compose plugin not found. Update Docker Desktop, then run install.cmd again."
}

$envPath = Join-Path $root ".env"
if (Test-Path -LiteralPath $envPath) {
    Info "Using existing .env - keys were not changed."
} else {
    Copy-Item -LiteralPath (Join-Path $root ".env.example") -Destination $envPath
    if ($NoPrompt) {
        Info "NoPrompt: keys left empty."
    } else {
        Info "Enter free API keys. Press Enter to skip a provider."
        $gemini = Read-Key "Gemini key" "Gemini free API key"
        $groq = Read-Key "Groq key" "Groq free API key (optional)"
        if (-not $gemini -and -not $groq) {
            Warn "No key entered - AI actions need at least one free key."
        }
        $lines = @(Get-Content -LiteralPath $envPath | Where-Object {
            $_ -notmatch '^\s*(GEMINI_API_KEY|GROQ_API_KEY)\s*='
        })
        $lines += "GEMINI_API_KEY=$gemini"
        $lines += "GROQ_API_KEY=$groq"
        [IO.File]::WriteAllLines($envPath, [string[]]$lines)
        Info "Keys saved to .env (gitignored, never printed)."
    }
}

& docker compose config --quiet
if ($LASTEXITCODE -ne 0) {
    Die "Compose config is invalid. Check .env and docker-compose.yml."
}

Info "Building and starting CVPolish..."
& docker compose up -d --build
if ($LASTEXITCODE -ne 0) {
    Die "docker compose up failed. Check: docker compose logs --tail=50"
}

$apiReady = Wait-Url "http://localhost:8000/health" "Backend"
$webReady = Wait-Url "http://localhost:3000" "Frontend"
if (-not $apiReady -or -not $webReady) {
    Die "Some services are not ready. Check: docker compose logs --tail=50"
}

Write-Host "`nCVPolish is running:"
Write-Host "  App:      http://localhost:3000"
Write-Host "  API docs: http://localhost:8000/docs"
Write-Host "`nNext: create your profile, paste a job description, then generate a CV."
Write-Host "Your keys stay in local .env - nothing is hosted or shared."
