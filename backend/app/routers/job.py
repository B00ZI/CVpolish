"""Job endpoints — backend/API.md pages 2-3:

    GET    /api/jobs          -> light JobCard list, newest first
    POST   /api/jobs          -> create the job: AI writes cv + keywords
    GET    /api/jobs/{id}     -> full job (workspace mount)
    PATCH  /api/jobs/{id}     -> rename title/fileName, flip active language
    PUT    /api/jobs/{id}/cv  -> autosave: replace cv or cvFr
    POST   /api/jobs/{id}/motivation-letter -> AI Refresh of the letter
    DELETE /api/jobs/{id}     -> 204 (trash icon)

AI is required for AI features: create/translate/integrate/letter answer 503 with
a readable detail when the model can't run — no fake fallback CVs. The
scan itself never uses AI: the frontend computes chips/score live from
`keywords` + the displayed CV; `to_card` runs the SAME rule at read time
for the home list (API.md §4b — change both sides in one commit).
"""
import re
from collections import Counter
from difflib import SequenceMatcher
from datetime import datetime, timezone
from uuid import uuid4
from app.core.ai import AIError, call
import json 
from fastapi import APIRouter, Depends, HTTPException, status
from fastapi.responses import JSONResponse
from sqlalchemy.orm import Session

from app.core.database import get_db
from app.models.job import Job as JobModel
from app.models.profile import Profile
from app.routers.profile import to_response
from app.schemas.job import (
    CreateJobRequest,
    Keyword,
    Job,
    JobCard,
    PatchJobRequest,
    MasterProfileResponse,
    JobCvBody,
    TranslateRequest,
    TranslateResponse,
    IntegrateMissingRequest,
    IntegrateMissingResponse,
    MotivationLetterResponse,
)
from app.schemas.profile import Experience, Project, SkillGroup

router = APIRouter()


# ---------- Keyword scan contract (backend/API.md 4b) ----------
# Must produce the same numbers as frontend/lib/cv-text.ts. Change both together.


def cv_text(cv_data: dict) -> str:
    """Rule 1 — the exact text the scan sees, lowercased. Nothing else.
    Nulls are empty strings (Pydantic emits None for optional fields) —
    the frontend twin does the same with `?? ""`."""
    def val(d, key):
        return str((d.get(key) or ""))

    def words(d, key):
        return " ".join(x for x in (d.get(key) or []) if isinstance(x, str))

    contact = cv_data.get("contact") or {}
    parts = [val(contact, "fullName"), val(contact, "targetTitle"), val(cv_data, "summary")]
    for e in cv_data.get("experience") or []:
        parts.extend(
            [
                val(e, "jobTitle"),
                val(e, "company"),
                val(e, "location"),
                words(e, "technologies"),
                words(e, "bullets"),
            ]
        )
    for prj in cv_data.get("projects") or []:
        parts.extend(
            [
                val(prj, "name"),
                words(prj, "techStack"),
                val(prj, "description"),
                words(prj, "bullets"),
            ]
        )
    for g in cv_data.get("skillGroups") or []:
        parts.append(words(g, "skills"))
    for ed in cv_data.get("education") or []:
        parts.extend(
            [
                val(ed, "degree"),
                val(ed, "major"),
                val(ed, "university"),
                val(ed, "location"),
            ]
        )
    for cert in cv_data.get("certifications") or []:
        parts.extend([val(cert, "name"), val(cert, "issuer")])
    return " ".join(parts).lower()


def _hit(text: str, term: str) -> bool:
    """Rule 3 — case-insensitive word-boundary match (`text` is already
    lowercased). Guards only where the term's edge is a word char, so
    C++, C#, .net and Node.js still match; "git" no longer matches
    "github". The frontend twin lives in cv-text.ts."""
    t = term.lower().strip()
    if not t:
        return False
    pat = re.escape(t)
    if t[0].isalnum():
        pat = r"(?<![a-z0-9])" + pat
    if t[-1].isalnum():
        pat = pat + r"(?![a-z0-9])"
    return re.search(pat, text) is not None


def keyword_hit(text: str, kw: dict) -> bool:
    """Rule 3 for a whole keyword: the term OR any alias hits."""
    if _hit(text, str(kw.get("term", ""))):
        return True
    return any(_hit(text, str(a)) for a in kw.get("aliases") or [])


def score_keywords(cv_data: dict, keywords: list) -> tuple[int, int, int]:
    """Rules 3-4 — (score, required-found, required-missing) against
    cv_text. Score counts the `required` tier only; optional keywords
    never move it. 0 when the JD states no required keyword."""
    text = cv_text(cv_data)
    required = [k for k in keywords if (k or {}).get("tier") == "required"]
    found = sum(1 for k in required if keyword_hit(text, k))
    total = len(required)
    # JS Math.round parity (Python round() is banker's) — both sides must agree.
    score = int(found / total * 100 + 0.5) if total else 0
    return score, found, total - found


def clean_keywords(raw) -> list[dict]:
    """Rule 2 — validate what the model returned: strip, drop empties,
    dedupe terms case-insensitively, ≤5 aliases each (alias ≠ term),
    tier defaults to 'required'. No count cap — the model self-curates."""
    if not isinstance(raw, list):
        raise ValueError("keywords must be a list")
    out: list[dict] = []
    seen: set[str] = set()
    for item in raw:
        if not isinstance(item, dict):
            continue
        term = str(item.get("term", "")).strip()
        if not term or term.lower() in seen:
            continue
        seen.add(term.lower())
        aliases: list[str] = []
        raw_aliases = item.get("aliases")
        if isinstance(raw_aliases, list):
            for a in raw_aliases:
                a = str(a).strip()
                if (
                    a
                    and a.lower() != term.lower()
                    and a.lower() not in {x.lower() for x in aliases}
                    and len(aliases) < 5
                ):
                    aliases.append(a)
        tier = "optional" if item.get("tier") == "optional" else "required"
        out.append({"term": term, "aliases": aliases, "tier": tier})
    return out


def clean_application_notes(raw) -> list[str]:
    """Non-skill requirements from the JD: short strings, no duplicates."""
    if not isinstance(raw, list):
        return []
    out: list[str] = []
    for item in raw:
        if not isinstance(item, str):
            continue
        s = " ".join(item.split())
        if s and s not in out:
            out.append(s)
        if len(out) == 8:
            break
    return out


def clean_motivation_letter(raw) -> str:
    """Short professional letter: keep paragraph breaks, trim the edges.
    Missing/invalid replies become an empty string (Refresh can fix it)."""
    if not isinstance(raw, str):
        return ""
    text = raw.replace("\r\n", "\n").strip()
    # Collapse runs of 3+ blank lines to one blank line.
    while "\n\n\n" in text:
        text = text.replace("\n\n\n", "\n\n")
    return text[:6000]


def validate_skill_groups(returned, source_groups: list) -> list[dict]:
    """Rule 9 — the model may regroup/reorder/rename groups, but the exact
    skill multiset must survive: none dropped, none invented, no duplicates.
    A one-character typo (bcryp/bcrypt) is repaired to the profile's spelling
    instead of discarding an otherwise usable CV."""
    if not isinstance(returned, list):
        raise ValueError("skillGroups must be a list")

    def key(s):
        return " ".join(str(s).split()).casefold()

    before = Counter(key(s) for g in source_groups for s in g.get("skills", []))
    canonical = {}
    for g in source_groups:
        for s in g.get("skills", []):
            canonical.setdefault(key(s), str(s))

    fixed = []
    for g in returned:
        if not isinstance(g, dict):
            raise ValueError("skillGroups must be a list of objects")
        item = dict(g)
        item["skills"] = [str(s) for s in g.get("skills", [])]
        fixed.append(item)

    after = Counter(key(s) for g in fixed for s in g["skills"])
    short = Counter({d: before[d] - after[d] for d in before if before[d] > after[d]})

    for g in fixed:
        for i, s in enumerate(g["skills"]):
            k = key(s)
            if k in before or not short:
                continue
            matches = [
                (SequenceMatcher(None, k, d).ratio(), d)
                for d in short
                if abs(len(k) - len(d)) <= 1
                and SequenceMatcher(None, k, d).ratio() >= 0.9
            ]
            if len(matches) != 1:
                continue
            best = matches[0][1]
            print(f"skillGroups: repaired typo {s!r} -> {canonical[best]!r}")
            g["skills"][i] = canonical[best]
            short[best] -= 1
            if short[best] == 0:
                del short[best]

    groups = [SkillGroup(**g) for g in fixed]
    after = Counter(key(s) for g in groups for s in g.skills)
    dropped = list((before - after).elements())
    invented = list((after - before).elements())
    if dropped or invented:
        raise ValueError(f"skillGroups changed: dropped={dropped} invented={invented}")
    return [g.model_dump() for g in groups]


def _parse_json(text):
    """Accept the model's reply even when it wrapped it in ```json fences.
    Rule 0 asks for raw JSON; free-tier replies fence often enough that
    stripping is cheaper than a spurious 503. None/bare text still raises."""
    if not isinstance(text, str):
        raise ValueError("no reply from the model")
    s = text.strip()
    if s.startswith("```"):
        s = re.sub(r"^```[a-zA-Z]*\s*", "", s)
        s = re.sub(r"\s*```$", "", s)
    return json.loads(s)


def _structural_intent(prompt: str) -> tuple[bool, bool]:
    """(allow_remove, allow_add) read from the user's own words. Default is a
    strict minimal diff: no entry may be added or removed unless asked."""
    text = " " + prompt.lower() + " "
    remove = (
        re.search(r"\b(remove|delete|drop|erase|take out|get rid of)\b", text)
        is not None
    )
    add = (
        re.search(r"\b(add|create|new|insert|include|introduce)\b", text)
        is not None
    )
    return remove, add


# ---------- the generation seam ----------


def generate_job(body: CreateJobRequest, profile_data: dict, events_out: list | None = None) -> dict:
    """The ONE place the job's CV is born. AI is required: the model reads
    profile + JD and returns {title, company, summary, keywords, experience,
    projects}; code merges the verbatim parts, drops any entry whose id
    isn't in the profile (never-invent), validates the keyword list.
    On ANY failure this raises — create_job turns it into a 503 and NO row
    is written (AI-required rule: honest error, no fake fallback CV).
    """
    first_line = next(
        (l.strip() for l in body.description.splitlines() if l.strip()), ""
    )
    detected_title = re.sub(r"^#+\s*", "", first_line)[:80]

    prompt = (
        "You are tailoring one candidate's CV to one specific job "
        "description.\nReturn ONLY raw JSON — no markdown, no code "
        "fences, no commentary.\n\n"
        "## Job description\n" + body.description + "\n\n"
        "## Candidate profile (the ONLY source of facts — never invent "
        "anything outside it)\n" + json.dumps(profile_data) + "\n\n"
        "## Return exactly this JSON structure\n"
        "{\n"
        '  "title": "<job title, read from the JD heading/first line>",\n'
        '  "company": "<company name if the JD explicitly states one, '
        'else empty string>",\n'
        '  "keywords": [\n'
        '    { "term": "<concrete skill/tool/practice from ANY section of '
        'the JD>",\n'
        '      "aliases": ["<other spellings/phrasings of the SAME term a '
        'CV might use; [] if none>"],\n'
        '      "tier": "required" }\n'
        "  ],\n"
        '  "application_notes": [\n'
        '    "<up to 4 short strings for non-skill requirements, work '
        'mode, languages, or submission rules>"\n'
        "  ],\n"
        '  "summary": "<80-120 word professional summary rewritten for '
        'THIS job>",\n'
        '  "motivationLetter": "<180-220 word professional letter focused '
        'on motivation and overall fit for THIS job>",\n'
        '  "experience": [ <subset of profile experience entries, see '
        "rules> ],\n"
        '  "projects": [ <subset of profile projects entries, see rules> '
        "],\n"
        '  "skillGroups": [\n'
        "    {\n"
        '      "id": "<keep existing group id or short slug>",\n'
        '      "category": "<JD-relevant group name>",\n'
        '      "skills": ["<existing skill from profile>"]\n'
        "    }\n"
        "  ]\n" 
        "}\n\n"
        "## Hard rules\n"
        "1. Return ONLY title, company, keywords, application_notes, "
        "summary, motivationLetter, experience, projects, skillGroups. "
        "Never echo contact, education, or certifications.\n"
        "2. keywords: scan the ENTIRE JD (intro, stack, "
        "responsibilities, required qualifications, and bonus/nice-to-have "
        "sections) and include EVERY concrete skill, tool, language, "
        "framework, protocol, or engineering practice mentioned — "
        "including lowercase items (e.g. kafka -> Kafka) and skills the "
        "candidate lacks. Skip soft-skill clichés and non-skill rules. "
        "Use short canonical terms, NOT sentences.\n"
        "3. tier: \"required\" when stated as a must / hard requirement; "
        "\"optional\" when nice-to-have / preferred / bonus.\n"
        "4. aliases: alternate spellings, abbreviations, and common "
        "phrasings of the SAME concept (\"postgres\", \"psql\" for "
        "PostgreSQL; \"rest api\", \"rest apis\", \"api endpoints\" for "
        "RESTful APIs). Never a different technology (GraphQL is not an "
        "alias of REST). \"[]\" when none.\n"
        "5. experience and projects: reuse entries from the profile with "
        "their original \"id\" — never invent an entry or an id. Keep only "
        "entries that give concrete evidence for THIS JD; drop entries "
        "with no relevant skill or outcome. No fixed count: keep as many "
        "as genuinely help the application. Keep all bullets and stack "
        "items on kept entries unless trimming redundant wording; order "
        "kept entries by relevance.\n"
        "6. Rewrite summary and bullets for THIS job using ONLY facts "
        "from the profile. Copy numbers, dates, and percentages/deltas "
        "verbatim — never recompute or round them. Whenever a keyword "
        "in `keywords` is supported by facts or tools in the profile "
        "(such as FastAPI/Express/API work supporting RESTful APIs), "
        "include that exact `term` string at least once in summary or a "
        "bullet so ATS matching finds it. Never insert unsupported "
        "skills into the CV. Weave special JD codes/phrases in "
        "naturally without meta-phrasing like \"Mentioning X\".\n"
        "7. application_notes: concise strings for years of "
        "experience, location/remote mode, language expectations, or "
        "application/link/code instructions.\n"
        "8. company: only if explicitly named in the JD; otherwise "
        "empty string.\n"
        "9. skillGroups: regroup and order the candidate's existing "
        "skills into categories suited to this JD (such as Backend & "
        "APIs, Databases, Cloud & DevOps, Frontend & UI, Tools). Keep "
        "every skill from the profile without dropping or inventing "
        "skills. Copy each skill string exactly as written — never "
        "retype, shorten or 'fix' its spelling (Bcrypt, not Bcryp).\n"
        "10. motivationLetter: a short high-level professional letter "
        "that MUST be 180-220 words (count them; never under 180), focused "
        "on motivation and overall fit for THIS job. Use only facts already "
        "present in the profile/CV; do not "
        "try to mention every keyword; no invented names, dates, or "
        "achievements; plain paragraphs separated by blank lines.\n"
    )
    text, events = call(prompt)
    if events_out is not None:
        events_out.extend(events)  # keep attempts even if validation fails
    raw = _parse_json(text)       # None / bad JSON / stray fences -> raises
    if not isinstance(raw, dict):
        raise ValueError("reply is not a JSON object")

    summary = raw.get("summary")
    title_raw = raw.get("title")
    company_raw = raw.get("company")
    if not isinstance(summary, str) or not summary.strip():
        raise ValueError("bad summary")
    if not isinstance(title_raw, str) or not isinstance(company_raw, str):
        raise ValueError("bad title/company")

    keywords = clean_keywords(raw.get("keywords"))
    if not keywords:
        raise ValueError("no keywords")

    exp_ids = {e.get("id") for e in profile_data.get("experience", [])}
    prj_ids = {p.get("id") for p in profile_data.get("projects", [])}
    exps_raw, prjs_raw = raw.get("experience"), raw.get("projects")
    if not isinstance(exps_raw, list) or not isinstance(prjs_raw, list):
        raise ValueError("experience/projects must be lists")
    exps = [e for e in (Experience(**x) for x in exps_raw) if e.id in exp_ids]
    prjs = [p for p in (Project(**x) for x in prjs_raw) if p.id in prj_ids]
    if len(exps) < len(exps_raw):
        print(f"generate: dropped {len(exps_raw) - len(exps)} unknown experience id(s)")
    if len(prjs) < len(prjs_raw):
        print(f"generate: dropped {len(prjs_raw) - len(prjs)} unknown project id(s)")
    skill_groups = validate_skill_groups(
        raw.get("skillGroups"), profile_data.get("skillGroups", [])
    )

    cv = {
        **profile_data,
        "summary": summary.strip(),
        "experience": [e.model_dump() for e in exps],
        "projects": [p.model_dump() for p in prjs],
        "skillGroups": skill_groups,
    }

    return {
        "cv": cv,
        "title": title_raw.strip() or detected_title,
        "company": company_raw.strip(),
        "keywords": keywords,
        "application_notes": clean_application_notes(raw.get("application_notes")),
        "motivation_letter": clean_motivation_letter(raw.get("motivationLetter")),
        "events": events,
    }


# ---------- row -> response helpers ----------


def row_keywords(row: JobModel) -> list:
    """analysis JSONB holds {keywords, applicationNotes, motivationLetter,
    aiEvents}. Bare lists from older rows still read as keywords."""
    raw = row.analysis
    if isinstance(raw, dict):
        raw = raw.get("keywords")
    return [k for k in raw if isinstance(k, dict)] if isinstance(raw, list) else []


def row_notes(row: JobModel) -> list[str]:
    """Application notes from the same JSONB — old rows have none."""
    raw = row.analysis
    if not isinstance(raw, dict):
        return []
    return [s for s in raw.get("applicationNotes", []) if isinstance(s, str)]


def row_ai_events(row: JobModel) -> list[dict]:
    """Model attempts from creation, stored beside keywords/notes."""
    raw = row.analysis
    if not isinstance(raw, dict):
        return []
    return [e for e in raw.get("aiEvents", []) if isinstance(e, dict)]


def row_motivation_letter(row: JobModel) -> str:
    """AI letter (creation draft or the latest Refresh) — old rows have none."""
    raw = row.analysis
    if not isinstance(raw, dict):
        return ""
    value = raw.get("motivationLetter", "")
    return value if isinstance(value, str) else ""


def analysis_payload(row: JobModel) -> dict:
    """The analysis JSONB as a dict — legacy bare keyword lists are wrapped
    so a write never loses the stored keywords."""
    raw = row.analysis
    if isinstance(raw, dict):
        return raw
    return {"keywords": raw if isinstance(raw, list) else []}


def to_response_job(row: JobModel) -> Job:
    return Job(
        id=row.id,
        language=row.language,
        title=row.title,
        company=row.company,
        description=row.description,
        createdAt=row.created_at.isoformat(),
        cv=row.cv,
        cvFr=row.cv_fr,
        fileName=row.file_name,
        keywords=[Keyword(**k) for k in row_keywords(row)],
        applicationNotes=row_notes(row),
        motivationLetter=row_motivation_letter(row),
        aiEvents=row_ai_events(row),
    )

# for the home page — score/counts computed HERE at read time (cards never
# ship the CV), same §4b rule the frontend runs live in the workspace.
def to_card(row: JobModel) -> JobCard:
    score, matched, missing = score_keywords(row.cv or {}, row_keywords(row))
    return JobCard(
        id=row.id,
        title=row.title,
        company=row.company,
        language=row.language,
        hasFr= row.cv_fr is not None ,
        createdAt=row.created_at.isoformat(),
        score=score,
        matchedCount=matched,
        missingCount=missing,
        fileName=row.file_name,
    )


# ---------- endpoints ----------


@router.get("", response_model=list[JobCard])
def list_jobs(db: Session = Depends(get_db)):
    rows = db.query(JobModel).order_by(JobModel.created_at.desc()).all()
    return [to_card(r) for r in rows]


@router.post("", response_model=Job, status_code=status.HTTP_201_CREATED)
def create_job(
    body: CreateJobRequest,
    db: Session = Depends(get_db),
):
    if len(body.description.strip()) == 0:
        raise HTTPException(
            status_code=status.HTTP_422_UNPROCESSABLE_CONTENT,
            detail="description can't be empty",
        )

    profile = db.query(Profile).first()
    if profile is None:
        raise HTTPException(
            status_code=status.HTTP_404_NOT_FOUND,
            detail="provide a profile to create jobs",
        )

    # model_dump at the DB border: the frozen cv ships as plain JSON.
    frozen = to_response(profile).model_dump()

    # AI is required: any model/validation failure -> honest 503, NO row.
    events: list[dict] = []
    try:
        generated = generate_job(body, frozen, events)
        events = generated.get("events", events)
    except AIError as e:
        print(e)
        return JSONResponse(
            status_code=status.HTTP_503_SERVICE_UNAVAILABLE,
            content={
                "detail": f"AI could not generate a CV — {e}; nothing was created.",
                "aiEvents": e.events,
            },
        )
    except Exception as e:
        print(e)
        return JSONResponse(
            status_code=status.HTTP_503_SERVICE_UNAVAILABLE,
            content={
                "detail": f"The AI reply couldn't be used — {e}; nothing was created.",
                "aiEvents": events,
            },
        )

    job = JobModel(
        id=f"job-{int(datetime.now(timezone.utc).timestamp() * 1000)}-{uuid4().hex[:8]}",
        language="en",
        title=generated["title"],
        company=generated["company"],
        description=body.description,  # verbatim, not the trimmed one
        cv=generated["cv"],
        analysis={
            "keywords": generated["keywords"],
            "applicationNotes": generated["application_notes"],
            "motivationLetter": generated["motivation_letter"],
            "aiEvents": generated.get("events", []),
        },
        ai_used=True,  # DB column only — the API no longer exposes it
    )
    db.add(job)
    db.commit()
    db.refresh(job)
    return to_response_job(job)




@router.get("/{id}", response_model=Job)
def get_job(id : str , db: Session = Depends(get_db)):

    job =  db.query(JobModel).filter(JobModel.id == id).first()
    if job is None:
            raise HTTPException(
                status_code=status.HTTP_404_NOT_FOUND,
                detail=f"no job with id {id}",
            )
    return to_response_job(job)
# rename title / fileName, flip the active language (EN/FR toggle)

@router.patch("/{id}", response_model=Job)
def patch_job(id: str, body: PatchJobRequest, db: Session = Depends(get_db)):
    job = db.query(JobModel).filter(JobModel.id == id).first()
    if job is None:
        raise HTTPException(
            status_code=status.HTTP_404_NOT_FOUND,
            detail=f"no job with id {id}",
        )

    if body.language == "fr" and job.cv_fr is None:
        raise HTTPException(
            status_code=status.HTTP_422_UNPROCESSABLE_CONTENT,
            detail="no cvFr translate first",
        )
    if body.title is not None and not body.title.strip():
        raise HTTPException(
            status_code=status.HTTP_422_UNPROCESSABLE_CONTENT,
            detail="title can't be empty",
        )
    if body.fileName is not None and not body.fileName.strip():
        raise HTTPException(
            status_code=status.HTTP_422_UNPROCESSABLE_CONTENT,
            detail="filename can't be empty",
        )

    if body.title is not None:
        job.title = body.title
    if body.fileName is not None:
        job.file_name = body.fileName
    if body.language is not None:
        job.language = body.language
    if body.motivationLetter is not None:
        # JSONB: reassign the dict — in-place key edits are not tracked.
        job.analysis = {
            **analysis_payload(job),
            "motivationLetter": body.motivationLetter.strip(),
        }

    db.commit()
    db.refresh(job)
    return to_response_job(job)






# autosave: replace the document the body asks for (else the active one)

@router.put("/{id}/cv", response_model=MasterProfileResponse)
def put_job_cv(id: str, body: JobCvBody, db: Session = Depends(get_db)):
    job = db.query(JobModel).filter(JobModel.id == id).first()
    if job is None:
        raise HTTPException(
            status_code=status.HTTP_404_NOT_FOUND,
            detail=f"no job with id {id}",
        )

    # One target, used for the guard, the write and the response.
    which = body.language or job.language
    if which == "fr" and job.cv_fr is None:
        raise HTTPException(
            status_code=status.HTTP_422_UNPROCESSABLE_CONTENT,
            detail="no cvFr translate first",
        )

    dump = body.cv.model_dump()
    if which == "fr":
        job.cv_fr = dump
    else:
        job.cv = dump
        # No analysis to refresh: chips/score are computed live by the
        # frontend and at read time by to_card — stored keywords never
        # depend on the CV text.
    db.commit()
    db.refresh(job)
    return MasterProfileResponse(**(job.cv_fr if which == "fr" else job.cv))




# AI translate (API.md #12) — cache rule FIRST: a French CV is paid once.
@router.post("/{id}/translate", response_model=TranslateResponse)
def translate_job(
    id: str,
    body: TranslateRequest,
    db: Session = Depends(get_db),
):
    job = db.query(JobModel).filter(JobModel.id == id).first()
    if job is None:
        raise HTTPException(
            status_code=status.HTTP_404_NOT_FOUND,
            detail=f"no job with id {id}",
        )
    if body.target != "fr":
        raise HTTPException(
            status_code=status.HTTP_422_UNPROCESSABLE_CONTENT,
            detail='only target "fr" is supported',
        )

    # Existing copy + no force -> hand it back, flip the view, no model call.
    if job.cv_fr is not None and not body.force:
        job.language = "fr"
        db.commit()
        db.refresh(job)
        return TranslateResponse(
            cached=True,
            cvFr=MasterProfileResponse(**job.cv_fr),
            language="fr",
            aiEvents=[],
        )

    source = job.cv or {}
    events: list[dict] = []
    try:
        prompt = (
            "You translate a CV from English to French.\n"
            "Return ONLY raw JSON — no markdown, no code fences, no "
            "commentary.\n\n"
            "## English CV (source)\n" + json.dumps(source) + "\n\n"
            "## Rules\n"
            "1. Translate every human-readable string to natural French: "
            "summary, job titles, bullets, skill group categories, degree, "
            "project descriptions, locations (\"Casablanca, Morocco\" -> "
            "\"Casablanca, Maroc\").\n"
            "2. Keep EXACTLY as they are: every \"id\" value; urls, emails "
            "and phone numbers; tech/product names (React, Next.js, Docker, "
            "PostgreSQL...); and the machine timestamp updatedAt.\n"
            "3. Keep the JSON structure identical — same keys, same nesting, "
            "same entries in the same order. Never drop, add or reorder "
            "anything.\n"
            "4. Dates inside text: English month names become French "
            "abbreviations (\"Feb 2023\" -> \"févr. 2023\"). A null endDate "
            "becomes the string \"Aujourd'hui\".\n"
        )
        text, events = call(prompt)
        raw = _parse_json(text)
        translated = MasterProfileResponse(**raw)  # shape must survive
        data = translated.model_dump()

        # Structure guard: ids, entry order and the exact skill multiset are
        # never translated — a crippled reply must not silently lose data.
        for key in (
            "experience", "projects", "skillGroups", "education", "certifications"
        ):
            src_ids = [x.get("id") for x in (source.get(key) or [])]
            out_ids = [x.get("id") for x in (data.get(key) or [])]
            if src_ids != out_ids:
                raise ValueError(f"{key} structure changed")
        data["skillGroups"] = validate_skill_groups(
            data.get("skillGroups"), source.get("skillGroups", [])
        )
        for key in ("phone", "email", "github", "linkedin", "portfolio"):
            if (source.get("contact") or {}).get(key) != (data.get("contact") or {}).get(key):
                raise ValueError(f"contact {key} changed")

        # Code wins on machine fields — never trust the model with them.
        data["updatedAt"] = source.get("updatedAt")

        job.cv_fr = data            # JSONB: reassign, never mutate in place
        job.language = "fr"
        db.commit()
        db.refresh(job)
        return TranslateResponse(
            cached=False,
            cvFr=MasterProfileResponse(**data),
            language="fr",
            aiEvents=events,
        )
    except AIError as e:
          print(e)
          db.rollback()
          return JSONResponse(
            status_code=status.HTTP_503_SERVICE_UNAVAILABLE,
            content={
                "detail": f"AI couldn't translate the CV — {e}; French version not created.",
                "aiEvents": e.events,
            },
        )
    except Exception as e:
        print(e)
        db.rollback()
        return JSONResponse(
            status_code=status.HTTP_503_SERVICE_UNAVAILABLE,
            content={
                "detail": f"The translation reply couldn't be used — {e}; French version not created.",
                "aiEvents": events,
            },
        )


@router.post("/{id}/integrate-missing", response_model=IntegrateMissingResponse)
def integrate_missing(
    id: str,
    body: IntegrateMissingRequest,
    db: Session = Depends(get_db),
):
    job = db.query(JobModel).filter(JobModel.id == id).first()
    if job is None:
        raise HTTPException(
                status_code=status.HTTP_404_NOT_FOUND,
                detail=f"no job with id {id}",
            )
    if not body.prompt or not body.prompt.strip():
        raise HTTPException(
                        status_code=status.HTTP_422_UNPROCESSABLE_CONTENT,
                        detail=f"prompt cant be empty",
                        )
    
    which = body.language or job.language
    if which == "fr" and job.cv_fr is None:
                 raise HTTPException(
                      status_code=status.HTTP_422_UNPROCESSABLE_CONTENT,
                      detail="no cvFr translate first",)

    if which == "fr":
            source = job.cv_fr  
    else:
            source =  job.cv 

    events: list[dict] = []
    try:
         prompt = (
             "You edit a CV at the user's request. Return ONLY raw JSON — "
             "no markdown, no commentary.\n\n"
             "## Task (the user's instruction — do exactly this, nothing "
             "more)\n" + body.prompt + "\n\n"
             "## CV\n" + json.dumps(source) + "\n\n"
             "## Rules\n"
             "1. MINIMAL DIFF: change only what the Task asks. \"Add X to "
             "project Y\" -> only that changes; every other string comes "
             "back identical. Never a full rewrite.\n"
             "2. Editable: summary, experience, projects, skills. Locked "
             "byte-for-byte: contact, education, certifications — copy "
             "exactly.\n"
             "3. DEFAULT: same ids, same entries, same order — never add, "
             "remove or reorder. If the Task explicitly asks to REMOVE an "
             "entry, omit only that entry. If the Task explicitly asks to "
             "ADD an entry, you may add one with a fresh id "
             "(\"exp-...\" / \"prj-...\") using ONLY facts stated in the "
             "Task or already in the CV. Never add or remove anything that "
             "was not asked.\n"
             "4. Never invent employers, dates, titles or numbers. A new "
             "entry may only use facts from the Task or the CV.\n"
             "5. Write in the CV's own language (French CV -> French text); "
             "tech names (GraphQL, React) stay as-is.\n"
         )
         text, events = call(prompt)
         raw = _parse_json(text)
         data = MasterProfileResponse(**raw).model_dump()

         # Locked sections: contact, education, certifications never change.
         # Normalize the stored row first — legacy JSONB may lack optional keys
         # that Pydantic fills with None, which would trip a spurious 503.
         source_norm = MasterProfileResponse(**source).model_dump()
         for key in ("contact", "education", "certifications"):
             if data.get(key) != source_norm.get(key):
                 raise ValueError(f"{key} must not change")

         # Structure guard: an entry may be dropped or added only when the
         # user's prompt asks for it. Kept entries stay in source order.
         allow_remove, allow_add = _structural_intent(body.prompt)

         def check_entries(returned, source_entries, label):
             source_map = {e.get("id"): e for e in source_entries}
             ids = [e.get("id") for e in returned]
             if len(set(ids)) != len(ids):
                 raise ValueError(f"duplicate {label} ids")
             missing = set(source_map) - set(ids)
             extra = set(ids) - set(source_map)
             if missing and not allow_remove:
                 raise ValueError(f"{label} entries removed without being asked")
             if extra and not allow_add:
                 raise ValueError(f"{label} entries added without being asked")
             kept = [i for i in ids if i in source_map]
             kept_set = set(kept)
             if kept != [i for i in source_map if i in kept_set]:
                 raise ValueError(f"{label} order changed")

         check_entries(
             data.get("experience", []), source.get("experience", []), "experience"
         )
         check_entries(
             data.get("projects", []), source.get("projects", []), "projects"
         )

         # "Never invent employers, dates, titles or numbers" is enforced for
         # kept entries too — only bullets/stack/skills may be rewritten.
         def check_kept_fields(returned, source_entries, label, locked):
             src = {e.get("id"): e for e in source_entries}
             for e in returned:
                 orig = src.get(e.get("id"))
                 if orig is None:
                     continue
                 for field in locked:
                     if e.get(field) != orig.get(field):
                         raise ValueError(f"{label} {field} changed without being asked")

         check_kept_fields(
             data.get("experience", []),
             source.get("experience", []),
             "experience",
             ("jobTitle", "company", "startDate", "endDate"),
         )
         check_kept_fields(
             data.get("projects", []),
             source.get("projects", []),
             "projects",
             ("name", "links"),
         )

         # Code wins on machine fields — never trust the model with them.
         data["updatedAt"] = source.get("updatedAt")

         if which == "fr":
               job.cv_fr = data
         else:
               job.cv = data
               # No analysis to refresh — live scan + to_card own it.

         db.commit()
         db.refresh(job)
         return IntegrateMissingResponse(cv=job.cv, cvFr=job.cv_fr, aiEvents=events)

          

    except AIError as e:
          print(e)
          db.rollback()
          return JSONResponse(
              status_code=status.HTTP_503_SERVICE_UNAVAILABLE,
              content={
                  "detail": f"AI couldn't complete the edit — {e}; nothing was changed.",
                 "aiEvents": e.events,
             },
         )
    except Exception as e :
         print(e)
         db.rollback()
         return JSONResponse(
             status_code=status.HTTP_503_SERVICE_UNAVAILABLE,
             content={
                 "detail": f"The edit reply couldn't be used — {e}; nothing was changed.",
                 "aiEvents": events,
             },
         )


              




# AI motivation letter (API.md #13) — explicit Refresh only. Uses the CV the
# user is currently editing (the active document) + the job description.
@router.post("/{id}/motivation-letter", response_model=MotivationLetterResponse)
def refresh_motivation_letter(id: str, db: Session = Depends(get_db)):
    job = db.query(JobModel).filter(JobModel.id == id).first()
    if job is None:
        raise HTTPException(
            status_code=status.HTTP_404_NOT_FOUND,
            detail=f"no job with id {id}",
        )

    if job.language == "fr" and job.cv_fr is not None:
        source = job.cv_fr
    else:
        source = job.cv

    events: list[dict] = []
    try:
        prompt = (
            "Write a short motivation letter for this job. "
            "Return ONLY raw JSON: {\"motivationLetter\": \"...\"}\n\n"
            "## Job description\n" + job.description + "\n\n"
            "## Candidate CV (only source of facts)\n"
            + json.dumps(source) + "\n\n"
            "## Application notes\n"
            + json.dumps(row_notes(job)) + "\n\n"
            "Rules:\n"
            "- 180-220 words, first person, specific to this job.\n"
            "- Focus on motivation and fit. Mention at most 1-2 relevant experiences "
            "or projects (projects count when experience is limited) and a few key technologies. "
            "Do not list everything from the CV.\n"
            "- Use only facts from the CV, job description, or notes. Never invent anything.\n"
            "- Write in the same language as the CV.\n"
            "- Plain paragraphs, no markdown, no placeholders."
                    )
        text, events = call(prompt)
        raw = _parse_json(text)
        if not isinstance(raw, dict):
            raise ValueError("reply is not a JSON object")
        letter = clean_motivation_letter(raw.get("motivationLetter"))
        if not letter:
            raise ValueError("the model returned no letter")

        # JSONB: reassign the dict — in-place key edits are not tracked.
        job.analysis = {**analysis_payload(job), "motivationLetter": letter}
        db.commit()
        db.refresh(job)
        return MotivationLetterResponse(motivationLetter=letter, aiEvents=events)
    except AIError as e:
        print(e)
        db.rollback()
        return JSONResponse(
            status_code=status.HTTP_503_SERVICE_UNAVAILABLE,
            content={
                "detail": f"AI couldn't write the letter — {e}; nothing was changed.",
                "aiEvents": e.events,
            },
        )
    except Exception as e:
        print(e)
        db.rollback()
        return JSONResponse(
            status_code=status.HTTP_503_SERVICE_UNAVAILABLE,
            content={
                "detail": f"The letter reply couldn't be used — {e}; nothing was changed.",
                "aiEvents": events,
            },
        )


@router.delete("/{id}", status_code=204)
def delete_job(id: str, db: Session = Depends(get_db)) :

    job =  db.query(JobModel).filter(JobModel.id == id).first()
    if job is None:
                    raise HTTPException(
                        status_code=status.HTTP_404_NOT_FOUND,
                        detail=f"no job with id {id}",
                    )

    db.delete(job)
    db.commit()
    return


