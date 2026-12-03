"""Profile endpoints — Page 1 of backend/API.md:

    GET    /api/profile       -> empty structure first time
    PUT    /api/profile       -> full replace (autosave)
    DELETE /api/profile       -> back to empty structure
    POST   /api/profile/fill  -> AI extracts a profile from pasted CV text

The AI endpoint returns a profile shape; the client merges only missing
fields and saves with the normal PUT. It never writes the DB itself.

(Extract-intelligence #4 was removed 2026-11-22 with the keyword redesign:
keywords now come from #6's model at job creation.)

Business logic goes in the endpoint bodies or small helper functions here;
the job endpoints live alongside this router in `app/routers/job.py`.
"""
import json
from datetime import datetime, timezone

from fastapi import APIRouter, Depends, HTTPException, status
from fastapi.responses import JSONResponse
from sqlalchemy.orm import Session

from app.core.ai import AIError, call
from app.core.database import get_db
from app.models.profile import Profile
from app.schemas.profile import (
    FillProfileRequest,
    FillProfileResponse,
    MasterProfileResponse,
    ProfileBase,
)

router = APIRouter()



# DB row -> the profile JSON the frontend expects; the updated_at COLUMN wins.
def to_response(profile: Profile) -> MasterProfileResponse:
    return MasterProfileResponse(
        **{
            **profile.data,
            "updatedAt": profile.updated_at.isoformat() if profile.updated_at else None,
        }
    )


# Empty profile: used by GET (never-saved) and DELETE (reset).
def empty_profile_response() -> MasterProfileResponse:
    return MasterProfileResponse(
        updatedAt=datetime.now(timezone.utc).isoformat()
    )




# GET to get a profile
@router.get("", response_model=MasterProfileResponse)
def get_profile(db: Session = Depends(get_db)):
    

    profile = db.query(Profile).first()
    if profile is None:
        return empty_profile_response()

    return to_response(profile)


FILL_PROMPT = """You extract a master CV profile from pasted CV text.
Return ONLY raw JSON — no markdown, no code fences, no commentary.

## Return exactly this structure
{
  "contact": {"fullName": "", "targetTitle": "", "phone": "", "email": "",
              "city": "", "github": null, "linkedin": null, "portfolio": null},
  "summary": "",
  "skillGroups": [{"id": "sg-1", "category": "", "skills": []}],
  "experience": [{"id": "exp-1", "jobTitle": "", "company": "", "location": "",
                  "startDate": "", "endDate": null, "bullets": [],
                  "technologies": []}],
  "projects": [{"id": "prj-1", "name": "", "description": "", "techStack": [],
                "links": [], "bullets": []}],
  "education": [{"id": "edu-1", "degree": "", "major": "", "university": "",
                 "location": "", "graduationYear": "", "coursework": []}],
  "certifications": [{"id": "cert-1", "name": "", "issuer": "", "year": ""}]
}

## Hard rules
1. Use ONLY facts explicitly stated in the text. Never invent a name,
   employer, date, number, school, degree, certificate or skill.
2. Unknown strings become ""; unknown optional values become null; unknown
   lists become []. Do not guess a target title or a location.
3. Copy dates, numbers and percentages verbatim — never recompute or round.
4. Keep bullets short and factual. Do not add a bullet that is not in the text.
5. Group only skills that appear in the text; copy their names exactly.
6. Ids must be short unique slugs within each list (sg-1, exp-1, prj-1,
   edu-1, cert-1). Do not include updatedAt or any extra key.
7. Write in English; keep technical terms (React, PostgreSQL) verbatim.

## Pasted CV text
"""


# AI-assisted profile fill (explicit button only; no DB write here).
@router.post("/fill", response_model=FillProfileResponse)
def fill_profile(body: FillProfileRequest):
    if not body.text.strip():
        raise HTTPException(
            status_code=status.HTTP_422_UNPROCESSABLE_CONTENT,
            detail="paste CV text to fill your profile",
        )

    try:
        text, events = call(FILL_PROMPT + body.text[:50_000])
        raw = json.loads(text)
        if not isinstance(raw, dict):
            raise ValueError("reply is not a JSON object")
        extracted = MasterProfileResponse(**raw)
    except AIError as e:
        print(e)
        return JSONResponse(
            status_code=status.HTTP_503_SERVICE_UNAVAILABLE,
            content={
                "detail": f"AI could not fill your profile — {e}; nothing changed.",
                "aiEvents": e.events,
            },
        )
    except Exception as e:
        print(e)
        return JSONResponse(
            status_code=status.HTTP_503_SERVICE_UNAVAILABLE,
            content={
                "detail": f"The AI reply couldn't be used — {e}; nothing changed.",
                "aiEvents": events,
            },
        )

    return FillProfileResponse(profile=extracted, aiEvents=events)


# PUT to create or update a profile
@router.put("", response_model=MasterProfileResponse)
def update_profile(data: ProfileBase, db: Session = Depends(get_db)):
    payload = data.model_dump()

    profile = db.query(Profile).first()

    if profile is None:
        new_profile = Profile(data=payload)
        db.add(new_profile)
        db.commit()
        db.refresh(new_profile)
        return to_response(new_profile)

    profile.data = payload
    db.commit()
    db.refresh(profile)
    return to_response(profile)


# DELETE to remove a profile and answer with the empty state
@router.delete("", response_model=MasterProfileResponse)
def delete_profile(db: Session = Depends(get_db)):
    

    profile = db.query(Profile).first()
    if profile is None:
        return empty_profile_response()

    db.delete(profile)
    db.commit()
    return empty_profile_response()
