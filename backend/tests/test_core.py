"""Fast unit tests — no DB, no network, no real AI calls.

Run from backend/: python -m unittest discover -s tests -v
"""
import json
import unittest
from unittest.mock import patch

from fastapi import HTTPException

from app.core import ai
from app.core.ai import AIError
from app.routers import job as job_mod
from app.routers import profile as profile_mod
from app.schemas.profile import FillProfileRequest


class ScanContract(unittest.TestCase):
    def test_score_rounds_like_javascript(self):
        kws = [
            {"term": t, "aliases": [], "tier": "required"}
            for t in ("React", "Kafka", "Python", "SQL", "Git", "Docker", "AWS", "GraphQL")
        ]
        for found, expected in ((1, 13), (5, 63), (8, 100)):
            cv = {"summary": " ".join(k["term"] for k in kws[:found])}
            self.assertEqual(job_mod.score_keywords(cv, kws), (expected, found, 8 - found))

    def test_optional_keywords_never_score(self):
        kws = [
            {"term": "React", "aliases": [], "tier": "required"},
            {"term": "Kafka", "aliases": [], "tier": "optional"},
        ]
        cv = {"summary": "Kafka only"}
        self.assertEqual(job_mod.score_keywords(cv, kws), (0, 0, 1))

    def test_word_boundaries(self):
        self.assertTrue(job_mod.keyword_hit("we use git daily", {"term": "Git", "aliases": []}))
        self.assertFalse(job_mod.keyword_hit("github", {"term": "Git", "aliases": []}))


class Cleaning(unittest.TestCase):
    def test_application_notes_cap_and_dedupe(self):
        raw = [f"note {i}" for i in range(10)] + ["  note  1 ", 5, "   "]
        self.assertEqual(job_mod.clean_application_notes(raw), [f"note {i}" for i in range(8)])

    def test_motivation_letter_keeps_paragraphs(self):
        text = "  First\r\n\r\n\r\n\r\nSecond  "
        self.assertEqual(job_mod.clean_motivation_letter(text), "First\n\nSecond")


class SkillGroups(unittest.TestCase):
    SOURCE = [
        {"id": "g1", "category": "Backend", "skills": ["Authentication (Bcrypt/JWT)", "Python"]},
        {"id": "g2", "category": "Tools", "skills": ["Git"]},
    ]

    def test_repairs_one_character_typo(self):
        returned = [
            {"id": "z1", "category": "APIs", "skills": ["authentication (bcryp/jwt)", "Python"]},
            {"id": "z2", "category": "Workflow", "skills": ["Git"]},
        ]
        fixed = job_mod.validate_skill_groups(returned, self.SOURCE)
        skills = {s for g in fixed for s in g["skills"]}
        self.assertIn("Authentication (Bcrypt/JWT)", skills)
        self.assertNotIn("authentication (bcryp/jwt)", skills)

    def test_rejects_real_changes(self):
        bad = [{"id": "g1", "category": "X", "skills": ["Python", "Kafka"]},
               {"id": "g2", "category": "Y", "skills": ["Git"]}]
        with self.assertRaises(ValueError):
            job_mod.validate_skill_groups(bad, self.SOURCE)


class AiHelper(unittest.TestCase):
    def test_reason_mapping(self):
        class E(Exception):
            status_code = 429

        self.assertEqual(ai._reason(TimeoutError("deadline exceeded")), "AI request timed out")
        self.assertEqual(ai._reason(E("quota")), "AI free-tier quota reached")

    def test_json_fences_stripped(self):
        self.assertEqual(ai._clean_json('```json\n{"a": 1}\n```'), '{"a": 1}')

    def test_skipped_candidates_emit_events(self):
        with patch.object(ai, "CANDIDATES", [(n, k, "", m, u) for n, k, _, m, u in ai.CANDIDATES]):
            with self.assertRaises(ai.AIError) as ctx:
                ai.call("p")
        events = ctx.exception.events
        self.assertEqual(len(events), 6)
        self.assertTrue(all(e["status"] == "failed" for e in events))
        self.assertTrue(all(e["reason"] == "no API key configured" for e in events))


class GenerationEvents(unittest.TestCase):
    def test_events_kept_when_reply_is_unusable(self):
        profile = {"experience": [], "projects": [], "skillGroups": []}
        body = type("Body", (), {"description": "React role"})()
        call_events = [{"provider": "gemini-lite", "status": "failed", "reason": "busy"}]
        events_out = []
        reply = json.dumps({"title": "X", "company": "", "summary": "", "keywords": []})
        with patch.object(job_mod, "call", return_value=(reply, call_events)):
            with self.assertRaises(ValueError):
                job_mod.generate_job(body, profile, events_out)
        self.assertEqual(events_out, call_events)


class ProfileFill(unittest.TestCase):
    EXTRACTED = {
        "contact": {"fullName": "Jane Doe", "email": "jane@example.com"},
        "summary": "React developer.",
        "skillGroups": [{"id": "sg-1", "category": "Frontend", "skills": ["React"]}],
        "experience": [], "projects": [], "education": [], "certifications": [],
    }
    EVENTS = [{"provider": "groq-20b", "status": "ok", "reason": None}]

    def test_rejects_blank_text(self):
        with self.assertRaises(HTTPException):
            profile_mod.fill_profile(FillProfileRequest(text="   "))

    def test_returns_shape_and_events(self):
        with patch.object(profile_mod, "call", return_value=(json.dumps(self.EXTRACTED), self.EVENTS)):
            result = profile_mod.fill_profile(FillProfileRequest(text="Jane Doe, React"))
        self.assertEqual(result.profile.contact.fullName, "Jane Doe")
        self.assertEqual([e.provider for e in result.aiEvents], ["groq-20b"])

    def test_ai_failure_is_503_with_events(self):
        err = AIError("AI is busy right now", [{"provider": "gemini-lite", "status": "failed", "reason": "busy"}])
        with patch.object(profile_mod, "call", side_effect=err):
            result = profile_mod.fill_profile(FillProfileRequest(text="Jane Doe"))
        self.assertEqual(result.status_code, 503)
        self.assertIn("AI could not fill your profile", result.body.decode())
        self.assertIn("busy", result.body.decode())


if __name__ == "__main__":
    unittest.main()
