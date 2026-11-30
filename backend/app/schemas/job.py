"""Pydantic schemas for the jobs endpoints (request + response bodies).

Validation-only layer: shapes come 1:1 from backend/API.md (Page 2 + 3).
The router imports these to validate what arrives and to guarantee what
leaves. Field names are camelCase — identical to the frontend types.
"""
from typing import Literal, List, Optional
from pydantic import BaseModel, Field

from app.schemas.profile import MasterProfileResponse, ProfileBase

Language = Literal["en", "fr"]


# ---------- requests ----------

class CreateJobRequest(BaseModel):
    """Body of POST /api/jobs — create + analyze in one call."""
    
    # Empty-after-trim and the 50k cap are checked in the router (422).
    description: str = Field(min_length=1, max_length=50_000)


class PatchJobRequest(BaseModel):
    """Body of PATCH /api/jobs/{id} — send ONLY the fields that changed.
    A field left out (None) means "don't touch it"."""
    title: Optional[str] = None
    fileName: Optional[str] = None
    language:  Optional[Language] = None
    motivationLetter: Optional[str] = Field(default=None, max_length=20_000)


class JobCvBody(BaseModel):
    """Body of PUT /api/jobs/{id}/cv — the whole edited frozen CV,
    full replace. `language` picks which document is replaced
    (omitted = the job's active one)."""
    cv: ProfileBase
    language:  Optional[Language] = None


class TranslateRequest(BaseModel):
    """Body of POST /api/jobs/{id}/translate. Only "fr" in v1 (router 422s
    anything else). `force: true` skips the cache rule and re-runs the
    model — it OVERWRITES the existing cvFr."""
    target: str = "fr"
    force: bool = False



# ---------- responses / data ----------

class Keyword(BaseModel):
    """One requirement the JD states. `term` is the canonical wording;
    `aliases` are other spellings the CV might use (postgres → PostgreSQL);
    `tier` separates hard requirements (red chip) from nice-to-haves
    (orange chip). Score counts `required` only."""
    term: str
    aliases: List[str] = []
    tier: Literal["required", "optional"] = "required"


class AiEvent(BaseModel):
    """One model attempt from the free-provider fallback loop."""
    provider: str
    status: str
    reason: Optional[str] = None


class JobCard(BaseModel):
    """Light projection for GET /api/jobs (home cards) — never ships cv,
    description or keywords, only what the card renders. score/matchedCount/
    missingCount are computed at read time from cv + keywords (required
    tier only) — see API.md §4b."""
    id: str
    title: str
    company: str = ""            
    
    language: Language
    hasFr : bool 
    createdAt: str
    score: int
    matchedCount: int
    missingCount: int
    fileName: Optional[str] = None


class Job(BaseModel):
    """The full job returned by POST /api/jobs, GET /api/jobs/{id} and PATCH."""
    id: str
    language: Language
    title: str
    company: str = ""
    
    description: str
    createdAt: str
    cv: MasterProfileResponse
    cvFr : Optional[MasterProfileResponse] =  None 
    fileName: Optional[str] = None
    keywords: List[Keyword] = []   # set at creation by #6's model; never scored server-side on this doc
    applicationNotes: List[str] = []  # non-skill requirements from the JD
    motivationLetter: str = ""        # AI draft, created with the CV; editable
    aiEvents: List[AiEvent] = []      # model attempts from create (display only)


class MotivationLetterResponse(BaseModel):
    """Body of POST /api/jobs/{id}/motivation-letter — only the field the
    client adopts plus the model attempts."""
    motivationLetter: str
    aiEvents: List[AiEvent] = []


class TranslateResponse(BaseModel):
    """Body of POST /api/jobs/{id}/translate — small by design: the client
    adopts these three fields directly, it does not re-fetch the Job."""
    cached: bool                      # true = saved cvFr reused, zero model calls
    cvFr: Optional[MasterProfileResponse] = None
    language: Language
    aiEvents: List[AiEvent] = []

class IntegrateMissingRequest(BaseModel):
    prompt: str                
    language: Optional[Language] = None      

class IntegrateMissingResponse(BaseModel):
    cv: MasterProfileResponse                # both docs back, one unchanged
    cvFr: Optional[MasterProfileResponse] = None
    aiEvents: List[AiEvent] = []