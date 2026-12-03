#!/usr/bin/env bash
set -euo pipefail

cd "$(dirname "$0")"

NO_PROMPT=0
if [ "${1:-}" = "--no-prompt" ]; then
  NO_PROMPT=1
fi

info() { printf '%s\n' "$*"; }
warn() { printf '%s\n' "$*" >&2; }
die() { printf '\n%s\n' "$*" >&2; exit 1; }

read_key() {
  local prompt="$1" value=""
  if [ -r /dev/tty ]; then
    printf '%s (hidden): ' "$prompt" >&2
    IFS= read -r -s value 2>/dev/null < /dev/tty || IFS= read -r -s value
  else
    IFS= read -r -s -p "$prompt (hidden): " value
  fi
  printf '\n' >&2
  printf '%s' "$value"
}

wait_url() {
  local url="$1" label="$2" timeout="${3:-180}" end=$((SECONDS + ${3:-180}))
  if ! command -v curl >/dev/null 2>&1; then
    warn "curl not found — skipping $label check."
    return 0
  fi
  while [ "$SECONDS" -lt "$end" ]; do
    if curl -fsS -o /dev/null --max-time 5 "$url"; then
      info "$label ready"
      return 0
    fi
    sleep 3
  done
  warn "$label did not become ready in ${timeout}s."
  return 1
}

for required in docker-compose.yml .env.example backend/Dockerfile frontend/Dockerfile; do
  [ -f "$required" ] || die "Missing $required — run this from the CVPolish repo root."
done

command -v docker >/dev/null 2>&1 || die "Docker not found. Install Docker, then run ./install.sh again."
docker info >/dev/null 2>&1 || die "Docker is installed but not running. Start Docker, then run ./install.sh again."
docker compose version >/dev/null 2>&1 || die "Docker Compose plugin not found. Update Docker, then run ./install.sh again."

if [ -f .env ]; then
  info "Using existing .env — keys were not changed."
else
  cp .env.example .env
  if [ "$NO_PROMPT" -eq 1 ]; then
    info "NoPrompt: keys left empty."
  else
    info "Enter free API keys. Press Enter to skip a provider."
    gemini="$(read_key 'Gemini free API key')"
    groq="$(read_key 'Groq free API key (optional)')"
    gemini="${gemini#"${gemini%%[![:space:]]*}"}"
    gemini="${gemini%"${gemini##*[![:space:]]}"}"
    groq="${groq#"${groq%%[![:space:]]*}"}"
    groq="${groq%"${groq##*[![:space:]]}"}"
    case "$gemini$groq" in
      *[[:space:]\"#]*) die "Keys cannot contain spaces, quotes or #." ;;
    esac
    [ -n "$gemini$groq" ] || warn "No key entered — AI actions need at least one free key."
    tmp="$(mktemp)"
    trap 'rm -f "$tmp"' EXIT
    grep -Ev '^[[:space:]]*(GEMINI_API_KEY|GROQ_API_KEY)[[:space:]]*=' .env > "$tmp" || true
    printf 'GEMINI_API_KEY=%s\nGROQ_API_KEY=%s\n' "$gemini" "$groq" >> "$tmp"
    mv "$tmp" .env
    trap - EXIT
    info "Keys saved to .env (gitignored, never printed)."
  fi
fi

docker compose config --quiet || die "Compose config is invalid. Check .env and docker-compose.yml."

info "Building and starting CVPolish..."
docker compose up -d --build || die "docker compose up failed. Check: docker compose logs --tail=50"

ok=0
wait_url "http://localhost:8000/health" "Backend" || ok=1
wait_url "http://localhost:3000" "Frontend" || ok=1
[ "$ok" -eq 0 ] || die "Some services are not ready. Check: docker compose logs --tail=50"

printf '\nCVPolish is running:\n'
printf '  App:      http://localhost:3000\n'
printf '  API docs: http://localhost:8000/docs\n'
printf '\nNext: create your profile, paste a job description, then generate a CV.\n'
printf 'Your keys stay in local .env — nothing is hosted or shared.\n'
