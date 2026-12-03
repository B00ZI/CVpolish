"""Shared response shapes used by more than one API schema."""
from typing import Optional

from pydantic import BaseModel


class AiEvent(BaseModel):
    """One model attempt from the free-provider fallback loop."""
    provider: str
    status: str
    reason: Optional[str] = None
