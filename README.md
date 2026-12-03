# CVPolish

Paste a job description → AI tailors your CV from one master profile → see keyword gaps → click for a French version → print to PDF.

Free AI models only (Gemini / Groq free tiers). Personal tool, built to be fast and light: Postgres + FastAPI + Next.js, all in Docker.

## One-command install

```bat
rem Windows — double-click install.cmd, or run:
install.cmd
```

```bash
# macOS / Linux
./install.sh
```

The installer checks Docker, creates `.env`, asks for free API keys with hidden input, and starts the app. Existing `.env` files are never changed. Keys stay in local `.env` (gitignored) — nothing is hosted or shared.

## Quick start

```bash
cp .env.example .env        # add a free GEMINI_API_KEY and/or GROQ_API_KEY
docker compose watch        # dev: hot reload on both sides
```

Open http://localhost:3000. Backend: http://localhost:8000 (`/health`, `/docs`).

For a plain run without live reload: `docker compose up -d --build`.

> On Windows, use `docker compose watch` for development. A plain `up` serves the image's files, not your local edits; after frontend changes without watch, run `docker compose build frontend && docker compose up -d frontend`.

## What it does

- **One master profile** (`/profile`) — the single English source of truth. Autosaves as you type. Paste text from an existing CV and click **Fill with AI** to add only the fields you left empty (existing data is never overwritten).
- **New CV** (`/jobs/new`) — paste a job posting. The AI writes a tailored CV, extracts keywords, writes a short motivation letter, and records which free models were tried. Nothing is stored if the AI fails (readable `503`).
- **Workspace** (`/jobs/[id]`) — live keyword scan (green = covered, red = required gap, orange = nice-to-have), editable A4 CV preview, per-entry restore, "not included by AI" list, collapsible application notes and motivation letter, EN/FR toggle, "Polish with AI" editor, Print / Save as PDF.
- **French version** — generated once, saved as `cvFr`, reused for free on later visits (force to redo).
- **Scan is pure code** — no AI calls for scanning, editing, saving or printing. Backend and frontend use the same word-boundary rule.

## Rules

- Free models only; no paid APIs, no embeddings, no vector DB, no Redis.
- AI is required for AI features. Failure → `503` with a readable `detail`, never a fake CV or silent success.
- AI runs only on explicit actions (create, translate, AI editor, letter refresh, profile fill) — never on page load.

## Layout

```
backend/   FastAPI + SQLAlchemy + Postgres; API contract in backend/API.md
frontend/  Next.js 16 + React 19 + Tailwind v4 + shadcn/ui
docker-compose.yml   db (:5432) + backend (:8000) + frontend (:3000)
AGENTS.md  rules, decisions and the full progress log (read before changing code)
```

## Checks

```bash
# frontend (from frontend/)
npx.cmd tsc --noEmit
npm.cmd run lint

# backend (from backend/, host venv or container)
python -m py_compile app/routers/job.py
python -m unittest discover -s tests -v
```

`backend/tests/test_core.py` holds fast unit checks (scan math, guards, AI helper, profile fill). Full DB-backed integration suites are still kept as local temp scripts; `backend/API.md` is the source of truth for endpoints and schemas.

## Status

The core loop works end to end. For an existing CV, paste its text into `/profile` instead of uploading a PDF. Still not done: a real PDF upload/parse endpoint and a public demo deploy.
