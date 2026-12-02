"use client";

import { useEffect, useMemo, useRef, useState } from "react";
import Link from "next/link";
import {
  Check,
  ChevronDown,
  Copy,
  FileText,
  Loader2,
  Printer,
  Sparkles,
} from "lucide-react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { Textarea } from "@/components/ui/textarea";
import { toast } from "sonner";
import { cn } from "@/lib/utils";
import { ThemeToggle } from "@/components/theme-toggle";
import { BackLink, TopBar } from "@/components/top-bar";
import type { AiEvent, Job, Keyword, Language, MasterProfile } from "@/lib/types";
import {
  getJob,
  integrateJob,
  patchJob,
  putCv,
  refreshMotivationLetter,
  translateJob,
} from "@/lib/jobs-store";
import { AiActivity, type AiActivityState } from "@/components/ai-activity";
import { loadProfile } from "@/lib/profile-store";
import { ApiError, errMsg } from "@/lib/api";
import { defaultCvFileName } from "@/lib/filename";
import { analyzeKeywords, cvText, type ScanResult } from "@/lib/cv-text";
import { CvPreview } from "./cv-preview";

type RestorableEntry = {
  id: string;
  label: string;
  kind: "experience" | "project";
};

interface AnalysisBlockProps {
  /** Required keywords present on the CV right now (live scan, 0 API). */
  matchedLive: Keyword[];
  /** Required keywords absent from the CV → red chips. */
  missingLive: Keyword[];
  /** Optional keywords present → lighter green chips (never scored). */
  optionalFound: Keyword[];
  /** Optional keywords absent → orange chips (never counted in score). */
  optionalMissing: Keyword[];
  targets: { id: string; label: string }[];
  categories: { id: string; label: string }[];
  onQuickAdd: (kw: string, categoryId: string) => void;
  onNavigate: (targetId: string) => void;
  onHighlight: (kw: Keyword) => void;
}

export function Workspace({ jobId }: { jobId: string }) {
  const [job, setJob] = useState<Job | null | undefined>(undefined);
  // profile = the DISPLAYED CV document: job.cv (en) or job.cvFr (fr),
  // whichever job.language says is active. Edits write back to that one.
  const [profile, setProfile] = useState<MasterProfile | null>(null);
  // Master profile is read-only here — used to restore entries removed
  // from this job's CV. Failure to load it never blocks the workspace.
  const [master, setMaster] = useState<MasterProfile | null>(null);
  const [autofitting, setAutofitting] = useState(false);
  const [translating, setTranslating] = useState(false);
  const [refreshingLetter, setRefreshingLetter] = useState(false);
  // Floating AI status card (loading → outcome + which free models were
  // tried). Only for actions started in this session — never restored.
  const [aiActivity, setAiActivity] = useState<AiActivityState | null>(null);
  const polishing = autofitting || translating;
  const hitTimer = useRef<number | null>(null);
  // Debounced PUT of the edited CV document (inline edits + quick add).
  const saveTimer = useRef<number | null>(null);
  const pendingSave = useRef<{ doc: MasterProfile; lang: Language } | null>(null);
  // Debounced PATCH of manual motivation-letter edits.
  const letterTimer = useRef<number | null>(null);
  const pendingLetter = useRef<string | null>(null);
  const letterInflight = useRef<Promise<boolean> | null>(null);

  /** Push the latest pending edit to the server. Returns false on failure —
   *  AI actions must abort then instead of reading a stale document. */
  function flushSave(): Promise<boolean> {
    if (saveTimer.current) {
      clearTimeout(saveTimer.current);
      saveTimer.current = null;
    }
    const pending = pendingSave.current;
    if (!pending) return Promise.resolve(true);
    pendingSave.current = null;
    return putCv(jobId, pending.doc, pending.lang)
      .then(() => true)
      .catch((e) => {
        toast.error("Couldn't save the CV", { description: errMsg(e) });
        return false;
      });
  }

  function abortForUnsavedEdits() {
    setAiActivity({
      phase: "error",
      title: "Couldn't save your edits",
      detail: "The AI didn't run — your latest changes weren't saved.",
    });
  }

  function scheduleSave(doc: MasterProfile, lang: Language) {
    pendingSave.current = { doc, lang };
    if (saveTimer.current) clearTimeout(saveTimer.current);
    saveTimer.current = window.setTimeout(() => void flushSave(), 700);
  }

  function flushLetter(): Promise<boolean> {
    if (letterTimer.current) {
      clearTimeout(letterTimer.current);
      letterTimer.current = null;
    }
    const text = pendingLetter.current;
    if (text === null) return Promise.resolve(true);
    pendingLetter.current = null;
    const p = patchJob(jobId, { motivationLetter: text })
      .then(() => true)
      .catch((e) => {
        toast.error("Couldn't save the letter", { description: errMsg(e) });
        return false;
      });
    letterInflight.current = p;
    return p.finally(() => {
      if (letterInflight.current === p) letterInflight.current = null;
    });
  }

  function updateLetter(text: string) {
    if (!job) return;
    setJob((prev) => (prev ? { ...prev, motivationLetter: text } : prev));
    pendingLetter.current = text;
    if (letterTimer.current) clearTimeout(letterTimer.current);
    letterTimer.current = window.setTimeout(() => void flushLetter(), 700);
  }

  useEffect(() => {
    return () => {
      if (hitTimer.current) clearTimeout(hitTimer.current);
      void flushSave(); // don't lose the last edit on navigate-away
      void flushLetter();
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  /** Remove active highlight classes from the CV. */
  function clearHits() {
    document
      .querySelectorAll(".kw-hit, .kw-hit-soft")
      .forEach((el) => el.classList.remove("kw-hit", "kw-hit-soft"));
    const H = (CSS as unknown as { highlights?: Map<string, unknown> }).highlights;
    if (H) H.delete("kw");
    if (hitTimer.current) clearTimeout(hitTimer.current);
    hitTimer.current = null;
  }

  // Load the job from the backend (404/network error → not-found screen).
  useEffect(() => {
    let alive = true;
    // A CV just created on /jobs/new hands its success notice over through
    // sessionStorage. Take it on mount so a failed load can't leave it behind.
    const raw = sessionStorage.getItem("cvpolish.aiNotice");
    if (raw) {
      sessionStorage.removeItem("cvpolish.aiNotice");
      try {
        const n = JSON.parse(raw) as {
          title: string;
          detail?: string;
          events?: AiEvent[];
        };
        const notice: AiActivityState = {
          phase: "success",
          title: n.title,
          detail: n.detail,
          events: n.events ?? [],
        };
        window.setTimeout(() => setAiActivity(notice), 0);
      } catch {
        // ignore a malformed notice
      }
    }
    getJob(jobId)
      .then((j) => {
        if (!alive) return;
        setJob(j);
        setProfile(j.language === "fr" && j.cvFr ? j.cvFr : j.cv);
      })
      .catch(() => {
        if (!alive) return;
        setJob(null);
        setProfile(null);
      });
    return () => {
      alive = false;
    };
  }, [jobId]);

  useEffect(() => {
    let alive = true;
    loadProfile()
      .then((p) => {
        if (alive) setMaster(p);
      })
      .catch(() => undefined);
    return () => {
      alive = false;
    };
  }, []);

  /** Optimistic small field change (title / fileName / language) + PATCH,
   *  rolled back if the server rejects it. */
  function patch(fields: {
    title?: string;
    fileName?: string;
    language?: Language;
  }) {
    const before = job;
    setJob((prev) => (prev ? { ...prev, ...fields } : prev));
    patchJob(jobId, fields).catch((e) => {
      if (before) setJob(before);
      toast.error("Couldn't save", { description: errMsg(e) });
    });
  }

  /** Persist a CV edit (inline edits + quick add) into the DISPLAYED
   *  document — job.cv when English is active, job.cvFr when French is.
   *  The other version and the master profile stay untouched.
   *  Debounced PUT; chips/score update live from the new text (nothing
   *  is recomputed server-side). */
  function updateProfile(fn: (p: MasterProfile) => MasterProfile) {
    if (!profile || !job) return;
    const doc = fn(profile);
    const lang = job.language;
    setProfile(doc);
    setJob((prev) => {
      if (!prev) return prev;
      return lang === "fr" && prev.cvFr
        ? { ...prev, cvFr: doc }
        : { ...prev, cv: doc };
    });
    scheduleSave(doc, lang);
  }

  /** EN/FR toggle: switch which saved version is shown (PATCH language).
   *  FR only when a translation exists — otherwise the button translates. */
  function switchLang(lang: Language) {
    if (!job || job.language === lang) return;
    if (lang === "fr" && !job.cvFr) return;
    const shown = lang === "fr" ? job.cvFr : job.cv;
    if (!shown) return;
    patch({ language: lang });
    setProfile(shown);
    clearHits();
  }

  /** Translate button (explicit, never automatic) → POST translate.
   *  Cached server-side: an existing French copy comes back for free. */
  async function translate() {
    if (translating || !job) return;
    setTranslating(true);
    setAiActivity({
      phase: "loading",
      title: "Translating your CV…",
      detail: "Free models can take a minute.",
    });
    try {
      if (!(await flushSave())) {
        abortForUnsavedEdits();
        return;
      }
      const r = await translateJob(job.id);
      setJob((prev) =>
        prev ? { ...prev, cvFr: r.cvFr, language: r.language } : prev,
      );
      if (r.language === "fr" && r.cvFr) setProfile(r.cvFr);
      // Cache hit (not a failure): the saved copy came back, zero AI calls.
      setAiActivity(
        r.cached
          ? {
              phase: "success",
              title: "French copy reused",
              detail: "Already translated — no AI call needed.",
            }
          : {
              phase: "success",
              title: "French version ready",
              detail: "Saved — free to view from now on.",
              events: r.aiEvents ?? [],
            },
      );
    } catch (e) {
      setAiActivity({
        phase: "error",
        title: "Couldn't translate",
        detail: errMsg(e),
        events: e instanceof ApiError ? e.events : [],
      });
    } finally {
      setTranslating(false);
    }
  }

  /** Refresh letter (explicit) → POST motivation-letter. Reads the latest
   *  saved CV. Any pending manual letter edit is flushed first so an older
   *  PATCH can never land after the refreshed letter. Failure keeps the
   *  letter untouched. */
  async function refreshLetter() {
    if (refreshingLetter || !job) return;
    setRefreshingLetter(true);
    setAiActivity({
      phase: "loading",
      title: "Writing your motivation letter…",
      detail: "Free models can take a minute.",
    });
    try {
      const letterSaved = await flushLetter();
      if (letterInflight.current) await letterInflight.current;
      if (!letterSaved || !(await flushSave())) {
        abortForUnsavedEdits();
        return;
      }
      const r = await refreshMotivationLetter(job.id);
      setJob((prev) =>
        prev ? { ...prev, motivationLetter: r.motivationLetter } : prev,
      );
      setAiActivity({
        phase: "success",
        title: "Motivation letter ready",
        detail: "Saved under your CV — edit or copy it any time.",
        events: r.aiEvents ?? [],
      });
    } catch (e) {
      setAiActivity({
        phase: "error",
        title: "Couldn't write the letter",
        detail: errMsg(e),
        events: e instanceof ApiError ? e.events : [],
      });
    } finally {
      setRefreshingLetter(false);
    }
  }

  // ===== Live scan — THE one scan (API.md §4b Rule 5): the displayed CV
  // is re-checked against job.keywords on every edit. Word-boundary match,
  // tiers honored, nothing stored anywhere. =====
  const scan = useMemo<ScanResult>(() => {
    if (!job || !profile)
      return { score: 0, found: [], missing: [], optionalFound: [], optionalMissing: [] };
    return analyzeKeywords(cvText(profile), job.keywords);
  }, [profile, job]);
  const matchedLive = scan.found;
  const missingLive = scan.missing;
  const optionalFound = scan.optionalFound;
  const optionalMissing = scan.optionalMissing;
  const score = scan.score;

  // Navigation targets in the CV (edits where keywords can land manually)
  const targets = useMemo<{ id: string; label: string }[]>(() => {
    if (!profile) return [];
    return [
      { id: "summary", label: "Summary" },
      ...profile.experience.map((e) => ({
        id: e.id,
        label: `${e.jobTitle || "Experience"}${e.company ? ` — ${e.company}` : ""}`,
      })),
      ...profile.projects.map((p) => ({
        id: p.id,
        label: `Project — ${p.name || "untitled"}`,
      })),
    ];
  }, [profile]);

  const categories = (profile?.skillGroups ?? []).map((g) => ({
    id: g.id,
    label: g.category,
  }));

  // Real profile entries missing from the CV currently shown — the source
  // for the collapsed "Not included by AI" card after a removal.
  const restorable = useMemo<RestorableEntry[]>(() => {
    if (!master || !profile) return [];
    const expIds = new Set(profile.experience.map((e) => e.id));
    const prjIds = new Set(profile.projects.map((p) => p.id));
    return [
      ...master.experience
        .filter((e) => !expIds.has(e.id))
        .map((e) => ({
          id: e.id,
          label: e.jobTitle || "Experience",
          kind: "experience" as const,
        })),
      ...master.projects
        .filter((p) => !prjIds.has(p.id))
        .map((p) => ({
          id: p.id,
          label: p.name || "Project",
          kind: "project" as const,
        })),
    ];
  }, [master, profile]);

  if (job === undefined) {
    return (
      <div className="flex min-h-screen items-center justify-center text-sm text-muted-foreground">
        <Loader2 className="mr-2 h-4 w-4 animate-spin" />
        Loading…
      </div>
    );
  }

  if (job === null) {
    return (
      <div className="flex min-h-screen flex-col items-center justify-center gap-4 px-6 text-center">
        <h1 className="text-lg font-medium">Job not found</h1>
        <p className="max-w-sm text-sm text-muted-foreground">
          This CV isn&apos;t on the server (or the backend is down). Start a
          new one from a job description.
        </p>
        <Button asChild variant="outline">
          <Link href="/">Back to your CVs</Link>
        </Button>
      </div>
    );
  }

  if (!profile) {
    return (
      <div className="flex min-h-screen items-center justify-center text-sm text-muted-foreground">
        <Loader2 className="mr-2 h-4 w-4 animate-spin" />
        Loading…
      </div>
    );
  }

  /** Navigation: amber-highlight a section in the CV and scroll to it.
   *  Does not open any editor — the user picks edit or add. */
  function navigate(targetId: string) {
    const el = document.querySelector<HTMLElement>(
      `[data-cv-target="${targetId}"]`,
    );
    if (!el) return;
    clearHits();
    el.classList.add("kw-hit-soft");
    el.scrollIntoView({ behavior: "smooth", block: "center" });
    hitTimer.current = window.setTimeout(clearHits, 3000);
  }

  /** Word-level keyword hit: the term AND its aliases — only the exact
   *  word(s) turn emerald ~3s, via the CSS Custom Highlight API (no DOM
   *  mutation, React-safe). Old browsers fall back to span highlight. */
  function highlight(kw: Keyword) {
    const root = document.getElementById("cv-preview");
    if (!root) return;
    clearHits();

    const cssHighlights = (
      CSS as unknown as { highlights?: Map<string, unknown> }
    ).highlights;
    const RangeCtor = window.Range;
    const HighlightCtor = (
      window as unknown as { Highlight?: new (...r: Range[]) => unknown }
    ).Highlight;

    // Collect a Range per occurrence of the term OR any alias
    const needles = [kw.term, ...kw.aliases]
      .map((n) => n.trim().toLowerCase())
      .filter(Boolean);
    const ranges: Range[] = [];
    const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
    let node = walker.nextNode();
    while (node) {
      const text = (node as Text).data.toLowerCase();
      for (const needle of needles) {
        let from = 0;
        let idx = text.indexOf(needle, from);
        while (idx !== -1) {
          const r = new RangeCtor();
          r.setStart(node, idx);
          r.setEnd(node, idx + needle.length);
          ranges.push(r);
          from = idx + needle.length;
          idx = text.indexOf(needle, from);
        }
      }
      node = walker.nextNode();
    }

    if (ranges.length === 0) {
      toast("Not on the CV (yet)", {
        description: `"${kw.term}" appears nowhere in your CV text right now.`,
      });
      return;
    }

    const first = ranges[0].startContainer.parentElement ??
      (ranges[0].startContainer as Text).parentElement;
    first?.scrollIntoView({ behavior: "smooth", block: "center" });

    if (cssHighlights && HighlightCtor) {
      const hl = new HighlightCtor(...ranges);
      cssHighlights.set("kw", hl);
    } else {
      // Fallback: highlight the whole editable span (block level)
      for (const r of ranges) {
        const el = (r.startContainer as Text).parentElement;
        if (el && !el.classList.contains("kw-hit")) el.classList.add("kw-hit");
      }
    }
    hitTimer.current = window.setTimeout(clearHits, 3000);
  }

  /** Quick add: append a missing keyword to a skill category (0 tokens). */
  function quickAdd(kw: string, categoryId: string) {
    updateProfile((p) => ({
      ...p,
      skillGroups: p.skillGroups.map((g) =>
        g.id === categoryId && !g.skills.includes(kw)
          ? { ...g, skills: [...g.skills, kw] }
          : g,
      ),
    }));
  }

  /** Bring a real profile entry back into the ACTIVE CV only. */
  function restoreEntry(entry: RestorableEntry) {
    if (!master) return;
    if (entry.kind === "experience") {
      const found = master.experience.find((e) => e.id === entry.id);
      if (found) {
        updateProfile((p) => ({
          ...p,
          experience: [...p.experience, found],
        }));
      }
    } else {
      const found = master.projects.find((p) => p.id === entry.id);
      if (found) {
        updateProfile((p) => ({
          ...p,
          projects: [...p.projects, found],
        }));
      }
    }
    toast.success("Restored to this CV", {
      description: "From your profile — the profile itself is unchanged.",
    });
  }

  /** AI Editor: any free-text CV edit → POST integrate-missing against the
   *  ACTIVE document. A 503 (AI down) lands in catch — CV untouched. */
  async function autoFit(prompt: string) {
    if (autofitting || !job) return;
    setAutofitting(true);
    setAiActivity({
      phase: "loading",
      title: "Polishing your CV…",
      detail: "Free models can take a minute.",
    });
    try {
      if (!(await flushSave())) {
        abortForUnsavedEdits();
        return;
      }
      const r = await integrateJob(job.id, prompt, job.language);
      setJob((prev) =>
        prev ? { ...prev, cv: r.cv, cvFr: r.cvFr } : prev,
      );
      const doc = job.language === "fr" ? r.cvFr : r.cv;
      if (doc) setProfile(doc);
      setAiActivity({
        phase: "success",
        title: "AI applied your edit",
        detail: "Your prompt was woven into the CV.",
        events: r.aiEvents ?? [],
      });
    } catch (e) {
      setAiActivity({
        phase: "error",
        title: "Couldn't run the AI edit",
        detail: errMsg(e),
        events: e instanceof ApiError ? e.events : [],
      });
    } finally {
      setAutofitting(false);
    }
  }

  /** Print with the CV's filename pre-set — Chrome's "Save as PDF" uses the
   *  page title as the default save name; we restore it right after. */
  function printCv() {
    if (!job || !profile) return;
    const prev = document.title;
    document.title = job.fileName ?? defaultCvFileName(profile, job.language);
    window.print();
    window.addEventListener(
      "afterprint",
      () => {
        document.title = prev;
      },
      { once: true },
    );
  }

  return (
    <div className="min-h-screen print:min-h-0 lg:flex lg:h-screen lg:flex-col lg:overflow-hidden print:h-auto print:overflow-visible">
      {/* Top bar: back link · job title (opens details) · PDF file chip */}
      <TopBar
        left={
          <>
            <BackLink href="/">Your CVs</BackLink>
            <span aria-hidden className="block h-4 w-px bg-border" />
            <JobTitlePopover
              job={job}
              onSave={(title) => patch({ title })}
            />
            <FileChip
              job={job}
              onSave={(name) => patch({ fileName: name })}
            />
          </>
        }
        right={
          <>
            <LangToggle
              job={job}
              translating={translating}
              disabled={polishing}
              onSwitch={switchLang}
              onTranslate={translate}
            />
            <ThemeToggle />
          </>
        }
      />

      {/* Single view: two independent panes on desktop — the left panel
          is fully pinned (it never moves, no matter how far you scroll) */}
      <main className="mx-auto max-w-[1600px] px-6 pb-24 pt-8 print:p-0 lg:flex lg:min-h-0 lg:flex-1 lg:pb-2 lg:pr-3 print:h-auto print:overflow-visible">
        <div className="grid gap-6 lg:h-full lg:min-h-0 lg:w-full lg:grid-cols-[minmax(420px,520px)_1fr] lg:gap-10 print:block print:h-auto">
          {/* ===== Left: pinned score card + scrolling gaps + pinned footer ===== */}
          <aside className="flex flex-col gap-3 print:hidden lg:h-full lg:min-h-0 lg:pr-2">
            <div className="shrink-0">
              <ScoreCard
                matchedCount={matchedLive.length}
                missingCount={missingLive.length}
                optionalCount={optionalMissing.length}
                score={score}
              />
            </div>

            <div className="panel-scroll min-h-0 space-y-4 lg:flex-1 lg:overflow-y-auto">
              <AnalysisBlock
                matchedLive={matchedLive}
                missingLive={missingLive}
                optionalFound={optionalFound}
                optionalMissing={optionalMissing}
                targets={targets}
                categories={categories}
                onQuickAdd={quickAdd}
                onNavigate={navigate}
                onHighlight={highlight}
              />
              {job.applicationNotes?.length ? (
                <ApplicationNotesCard notes={job.applicationNotes} />
              ) : null}
              <RestorableCard entries={restorable} onRestore={restoreEntry} />
            </div>

            {/* Pinned action bar: AI edit above Print, both always visible */}
            <ActionBar
              autofitting={autofitting}
              onAutoFit={autoFit}
              onPrint={printCv}
            />
          </aside>

          {/* ===== Right: the live CV — scrolls independently; padding keeps
              the sheet from ending at the pane's bottom edge ===== */}
          <div className="relative min-w-0 lg:h-full lg:min-h-0 print:h-auto print:overflow-visible">
            <div className="cv-scroll min-w-0 pb-24 pr-4 print:h-auto print:overflow-visible print:pb-0 lg:h-full lg:overflow-y-auto">
              <div className="relative mx-auto w-fit rounded-lg">
                {polishing ? (
                  <div
                    aria-hidden
                    className="pointer-events-none absolute inset-x-0 top-0 z-10 h-0.5 overflow-hidden rounded-t-lg print:hidden"
                  >
                    <div className="cv-loading-bar" />
                  </div>
                ) : null}
                <CvPreview
                  profile={profile}
                  job={job}
                  onEditProfile={updateProfile}
                />
                <MotivationLetterCard
                  letter={job.motivationLetter ?? ""}
                  refreshing={refreshingLetter}
                  onChange={updateLetter}
                  onRefresh={refreshLetter}
                />
              </div>
            </div>

            {/* Docked to the CV pane, not the viewport, so it lines up with
                the sheet on desktop. Mobile keeps the viewport position. */}
            <AiActivity
              state={aiActivity}
              onClose={() => setAiActivity(null)}
              className="lg:absolute lg:bottom-4 lg:z-20"
            />
          </div>
        </div>
      </main>
    </div>
  );
}

/** EN/FR switch for the CV's two versions. EN = source (always there),
 *  FR = the translated copy (POST .../translate). Clicking FR with no copy
 *  yet runs the translate action instead of switching. */
function LangToggle({
  job,
  translating,
  disabled,
  onSwitch,
  onTranslate,
}: {
  job: Job;
  translating: boolean;
  disabled: boolean;
  onSwitch: (lang: Language) => void;
  onTranslate: () => void;
}) {
  const frReady = Boolean(job.cvFr);
  return (
    <div className="flex overflow-hidden rounded-lg border border-border">
      <button
        type="button"
        title="Show English CV"
        disabled={disabled}
        onClick={() => onSwitch("en")}
        className={cn(
          "px-2.5 py-1 text-xs transition-colors",
          disabled && "opacity-50",
          job.language === "en"
            ? "bg-muted font-medium text-foreground"
            : "text-muted-foreground hover:text-foreground",
        )}
      >
        EN
      </button>
      <button
        type="button"
        title={frReady ? "Show French CV" : "Translate to French (AI)"}
        disabled={translating || disabled}
        onClick={() => (frReady ? onSwitch("fr") : onTranslate())}
        className={cn(
          "flex items-center gap-1 px-2.5 py-1 text-xs transition-colors",
          job.language === "fr"
            ? "bg-muted font-medium text-foreground"
            : "text-muted-foreground hover:text-foreground",
          translating && "opacity-70",
        )}
      >
        {translating ? <Loader2 className="h-3 w-3 animate-spin" /> : null}
        FR
        {!frReady && !translating ? (
          <Sparkles className="h-3 w-3 text-blue-600" />
        ) : null}
      </button>
    </div>
  );
}

/** Small popover next to the job title (same feel as the missing-keyword
 *  popover): rename the job — it's the navigation name on home cards — and
 *  re-read the original pasted posting. */
function JobTitlePopover({
  job,
  onSave,
}: {
  job: Job;
  onSave: (title: string) => void;
}) {
  const [open, setOpen] = useState(false);
  const [draft, setDraft] = useState(job.title);

  function changeOpen(v: boolean) {
    if (v) setDraft(job.title);
    setOpen(v);
  }

  function commit() {
    const v = draft.trim();
    if (v && v !== job.title) onSave(v);
    setOpen(false);
  }

  return (
    <Popover open={open} onOpenChange={changeOpen}>
      <PopoverTrigger asChild>
        <button
          type="button"
          title="Job title and original posting"
          className="min-w-0 truncate text-sm font-medium text-foreground/90 underline-offset-4 hover:underline"
        >
          {job.title}
          {job.company ? ` @ ${job.company}` : ""}
        </button>
      </PopoverTrigger>
      <PopoverContent align="start" className="w-[420px] space-y-3">
        <div>
          <Label htmlFor="job-title-input">Job title</Label>
          <Input
            id="job-title-input"
            value={draft}
            onChange={(e) => setDraft(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter") {
                e.preventDefault();
                commit();
              }
            }}
            className="mt-1.5"
          />
        </div>
        <div>
          <p className="text-xs font-medium text-muted-foreground">
            Original job description
          </p>
          <div className="cv-scroll mt-1.5 max-h-56 overflow-y-auto whitespace-pre-wrap rounded-md border border-border bg-muted/30 p-2.5 text-xs leading-relaxed">
            {job.description}
          </div>
        </div>
        <Button size="sm" className="w-full" disabled={!draft.trim()} onClick={commit}>
          Save title
        </Button>
      </PopoverContent>
    </Popover>
  );
}

/** Editable PDF filename chip in the top bar. Empty/blank name falls back
 *  to the default "Name - Position - LANG.pdf" derived from the frozen CV. */
function FileChip({
  job,
  onSave,
}: {
  job: Job;
  onSave: (name: string) => void;
}) {
  const fallback = defaultCvFileName(job.cv, job.language);
  const fileName = job.fileName?.trim() ? job.fileName : fallback;
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState("");

  function commit() {
    const v = draft.trim();
    if (v && v !== job.fileName) onSave(v);
    setEditing(false);
  }

  if (editing) {
    return (
      <Input
        autoFocus
        value={draft}
        onChange={(e) => setDraft(e.target.value)}
        onBlur={commit}
        onKeyDown={(e) => {
          if (e.key === "Escape") setEditing(false);
          else if (e.key === "Enter") {
            e.preventDefault();
            commit();
          }
        }}
        className="h-7 w-56 text-xs"
      />
    );
  }

  return (
    <button
      type="button"
      title="PDF filename — click to rename"
      onClick={() => {
        setDraft(fileName);
        setEditing(true);
      }}
      className="hidden shrink-0 items-center gap-1.5 whitespace-nowrap rounded-md border border-border bg-muted/40 px-2.5 py-1 text-xs text-muted-foreground transition-colors hover:text-foreground sm:flex"
    >
      <FileText className="h-3 w-3 shrink-0" />
      {fileName}
    </button>
  );
}

// ===== Score card + keyword scan + AI editor =====

/** Non-skill JD requirements — display only, never part of the CV or the
 *  keyword score. */
function ApplicationNotesCard({ notes }: { notes: string[] }) {
  return (
    <div className="rounded-xl border border-border bg-card print:hidden">
      <CollapsibleSection
        title="Application notes"
        count={notes.length}
        tone="neutral"
      >
        <p className="mt-1 text-[11px] text-muted-foreground">
          Other requirements from the posting — not skills.
        </p>
        <ul className="mt-3 space-y-1.5">
          {notes.map((note, i) => (
            <li
              key={`${i}-${note}`}
              className="rounded-lg border border-border bg-muted/30 px-2.5 py-1.5 text-[13px] leading-snug text-foreground"
            >
              {note}
            </li>
          ))}
        </ul>
      </CollapsibleSection>
    </div>
  );
}

/** Profile entries the AI left out of this CV. Hidden entirely when empty,
 *  collapsed by default so it never adds noise to the scan. */
function RestorableCard({
  entries,
  onRestore,
}: {
  entries: RestorableEntry[];
  onRestore: (entry: RestorableEntry) => void;
}) {
  if (entries.length === 0) return null;
  const kinds = new Set(entries.map((e) => e.kind));
  const noun =
    kinds.size === 1
      ? `${entries.length} ${entries[0].kind}${entries.length === 1 ? "" : "s"}`
      : `${entries.length} entries`;

  return (
    <div className="rounded-xl border border-border bg-card print:hidden">
      <CollapsibleSection
        title={`${noun} not included by AI`}
        count={entries.length}
        tone="neutral"
      >
        <p className="mt-1 text-[11px] text-muted-foreground">
          Left out of this CV — your profile keeps them.
        </p>
        <ul className="mt-3 space-y-2">
          {entries.map((e) => (
            <li
              key={`${e.kind}-${e.id}`}
              className="flex items-center justify-between gap-2 rounded-lg border border-border bg-muted/30 px-2.5 py-2"
            >
              <div className="min-w-0">
                <p className="truncate text-[13px] font-medium">
                  {e.kind === "experience" ? "Experience" : "Project"} — {e.label}
                </p>
                <p className="mt-0.5 text-[11px] text-muted-foreground">
                  Filtered out by AI for this job
                </p>
              </div>
              <Button
                type="button"
                size="sm"
                variant="outline"
                className="shrink-0"
                onClick={() => onRestore(e)}
              >
                Restore
              </Button>
            </li>
          ))}
        </ul>
      </CollapsibleSection>
    </div>
  );
}

// ===== Motivation letter — under the CV, screen only, editable + copyable =====

function MotivationLetterCard({
  letter,
  refreshing,
  onChange,
  onRefresh,
}: {
  letter: string;
  refreshing: boolean;
  onChange: (text: string) => void;
  onRefresh: () => void;
}) {
  const words = letter.trim() ? letter.trim().split(/\s+/).length : 0;

  async function copy() {
    try {
      await navigator.clipboard.writeText(letter);
      toast.success("Letter copied");
    } catch {
      toast.error("Couldn't copy the letter");
    }
  }

  return (
    <section className="mt-6 w-full rounded-xl border border-border bg-card px-5 py-4 print:hidden">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div>
          <p className="text-[13px] font-medium">Motivation letter</p>
          <p className="mt-0.5 text-[11px] text-muted-foreground">
            {words > 0
              ? `${words} words · edit it freely, changes save automatically`
              : "No letter saved yet — refresh to write one from this CV."}
          </p>
        </div>
        <div className="flex shrink-0 items-center gap-2">
          <Button
            type="button"
            variant="outline"
            size="sm"
            onClick={copy}
            disabled={!letter.trim()}
          >
            <Copy className="h-3.5 w-3.5" />
            Copy
          </Button>
          <Button
            type="button"
            variant="outline"
            size="sm"
            onClick={onRefresh}
            disabled={refreshing}
          >
            {refreshing ? (
              <Loader2 className="h-3.5 w-3.5 animate-spin" />
            ) : (
              <Sparkles className="h-3.5 w-3.5" />
            )}
            {refreshing ? "Refreshing…" : "Refresh letter"}
          </Button>
        </div>
      </div>
      <Textarea
        value={letter}
        onChange={(e) => onChange(e.target.value)}
        disabled={refreshing}
        rows={12}
        spellCheck
        placeholder="No letter yet — click Refresh letter to write one from this CV, or type your own."
        className="mt-3 min-h-56 resize-y text-[13px] leading-relaxed"
      />
    </section>
  );
}

// ===== Score card — pinned above the scrolling keyword lists =====

function ScoreCard({
  matchedCount,
  missingCount,
  optionalCount,
  score,
}: {
  matchedCount: number;
  missingCount: number;
  optionalCount: number;
  score: number;
}) {
  return (
    <div className="rounded-xl border border-border bg-card px-5 py-4">
      <div className="flex items-start justify-between gap-3">
        <div>
          <p className="text-[11px] font-medium uppercase tracking-wide text-muted-foreground">
            Match score
          </p>
          <p className="mt-1 text-[34px] font-medium leading-none tabular-nums tracking-tight">
            {score}%
          </p>
        </div>
        <span className="inline-flex shrink-0 items-center gap-1.5 rounded-full border border-border px-2.5 py-1 text-[11px] font-medium text-foreground">
          <Sparkles className="h-3.5 w-3.5" />
          AI tailored
        </span>
      </div>
      <div className="mt-3 h-2 overflow-hidden rounded-full bg-muted">
        <div
          className="h-full rounded-full bg-foreground transition-all duration-500"
          style={{ width: `${score}%` }}
        />
      </div>
      <div className="mt-3 flex flex-wrap gap-2">
        <span className="rounded-full border border-border px-2.5 py-1 text-[11px] font-medium text-foreground">
          {matchedCount} covered
        </span>
        <span className="rounded-full border border-border px-2.5 py-1 text-[11px] font-medium text-foreground">
          {missingCount} missing
        </span>
        <span className="rounded-full border border-border px-2.5 py-1 text-[11px] font-medium text-foreground">
          {optionalCount} optional
        </span>
      </div>
    </div>
  );
}

type CountTone = "green" | "red" | "orange" | "neutral";

const countTones: Record<CountTone, string> = {
  green:
    "border-emerald-200 bg-emerald-50 text-emerald-800 dark:border-emerald-900 dark:bg-emerald-950 dark:text-emerald-300",
  red: "border-red-200 bg-red-50 text-red-800 dark:border-red-900 dark:bg-red-950 dark:text-red-300",
  orange:
    "border-orange-200 bg-orange-50 text-orange-800 dark:border-orange-900 dark:bg-orange-950 dark:text-orange-300",
  neutral: "border-border bg-muted/50 text-muted-foreground",
};

/** Count pill — colored to match the group's chips, fixed width so every
 *  header lines up regardless of whether the count is one digit or two. */
function CountBadge({ count, tone }: { count: number; tone: CountTone }) {
  return (
    <span
      className={cn(
        "ml-auto inline-flex min-w-6 items-center justify-center rounded-full border px-1.5 py-0.5 text-[11px] font-medium tabular-nums",
        countTones[tone],
      )}
    >
      {count}
    </span>
  );
}

/** Collapsible section with a count that stays visible when closed, so the
 *  header tells you what's inside. Only "Missing" opens by default. */
function CollapsibleSection({
  title,
  count,
  tone,
  defaultOpen = false,
  children,
}: {
  title: string;
  count: number;
  tone: CountTone;
  defaultOpen?: boolean;
  children: React.ReactNode;
}) {
  const [open, setOpen] = useState(defaultOpen);
  return (
    <section className="px-5 py-4">
      <button
        type="button"
        onClick={() => setOpen((v) => !v)}
        aria-expanded={open}
        className="flex w-full items-center gap-2 text-left"
      >
        <ChevronDown
          className={cn(
            "h-4 w-4 shrink-0 text-muted-foreground transition-transform duration-200",
            !open && "-rotate-90",
          )}
        />
        <span className="text-[15px] font-medium">{title}</span>
        <CountBadge count={count} tone={tone} />
      </button>
      {open ? children : null}
    </section>
  );
}

function AnalysisBlock({
  matchedLive,
  missingLive,
  optionalFound,
  optionalMissing,
  targets,
  categories,
  onQuickAdd,
  onNavigate,
  onHighlight,
}: AnalysisBlockProps) {
  return (
    <div className="rounded-xl border border-border bg-card">
      <div className="border-b border-border px-5 py-4">
        <p className="text-sm font-medium">Keyword scan</p>
        <p className="mt-0.5 text-[11px] text-muted-foreground">
          Updates live as you edit the CV.
        </p>
      </div>
      <div className="divide-y divide-border">
        <CollapsibleSection
          title="You already have"
          count={matchedLive.length + optionalFound.length}
          tone="green"
        >
          {matchedLive.length === 0 && optionalFound.length === 0 ? (
            <p className="mt-1 text-[13px] text-muted-foreground">
              None of your keywords appear in this description — paste the full
              requirements section?
            </p>
          ) : (
            <div className="mt-2.5 flex flex-wrap gap-1.5">
              {matchedLive.map((kw) => (
                <MatchedChip key={kw.term} kw={kw} onHighlight={onHighlight} />
              ))}
              {optionalFound.map((kw) => (
                <MatchedChip
                  key={`optional-${kw.term}`}
                  kw={kw}
                  optional
                  onHighlight={onHighlight}
                />
              ))}
            </div>
          )}
        </CollapsibleSection>

        {/* Missing (required only — these drive the score): open by default */}
        <CollapsibleSection
          title="Missing from your data"
          count={missingLive.length}
          tone="red"
          defaultOpen
        >
          {missingLive.length === 0 ? (
            <p className="mt-1 flex items-center gap-1.5 text-[13px] text-emerald-700 dark:text-emerald-400">
              <Check className="h-3 w-3" />
              You cover every required keyword this job lists.
            </p>
          ) : (
            <>
              <p className="mt-1 text-[13px] text-muted-foreground">
                Type it in the CV and it turns green on its own — or use one of
                the actions below.
              </p>
              <div className="mt-2.5 flex flex-wrap gap-1.5">
                {missingLive.map((kw) => (
                  <KeywordChip
                    key={kw.term}
                    kw={kw}
                    tone="red"
                    targets={targets}
                    categories={categories}
                    onQuickAdd={(catId) => onQuickAdd(kw.term, catId)}
                    onNavigate={(targetId) => onNavigate(targetId)}
                  />
                ))}
              </div>
            </>
          )}
        </CollapsibleSection>

        {/* Optional (nice-to-have) — same actions as missing, orange, no score */}
        {optionalMissing.length > 0 ? (
          <CollapsibleSection
            title="Nice to have"
            count={optionalMissing.length}
            tone="orange"
          >
            <p className="mt-1 text-[13px] text-muted-foreground">
              Listed as optional in the job post — they don&apos;t affect your
              score.
            </p>
            <div className="mt-2.5 flex flex-wrap gap-1.5">
              {optionalMissing.map((kw) => (
                <KeywordChip
                  key={kw.term}
                  kw={kw}
                  tone="orange"
                  targets={targets}
                  categories={categories}
                  onQuickAdd={(catId) => onQuickAdd(kw.term, catId)}
                  onNavigate={(targetId) => onNavigate(targetId)}
                />
              ))}
            </div>
          </CollapsibleSection>
        ) : null}
      </div>
    </div>
  );
}

/** Pinned bottom bar of the left panel. "Polish with AI" sits above Print;
 *  opening it expands the prompt in place, with Print still below it. */
function ActionBar({
  autofitting,
  onAutoFit,
  onPrint,
}: {
  autofitting: boolean;
  onAutoFit: (prompt: string) => void;
  onPrint: () => void;
}) {
  const [open, setOpen] = useState(false);
  const [prompt, setPrompt] = useState("");

  return (
    <div className="shrink-0 border-t border-border bg-background pt-3">
      {open ? (
        <div className="mb-2 rounded-lg border border-border bg-muted/25 p-3">
          <p className="text-[13px] font-medium">AI Editor</p>
          <p className="mt-0.5 text-[11px] text-muted-foreground">
            Edit summary, experience &amp; projects, or add missing keywords
          </p>
          <Textarea
            autoFocus
            rows={3}
            value={prompt}
            onChange={(e) => setPrompt(e.target.value)}
            placeholder="Describe what to edit or which keywords to add…"
            className="mt-2"
          />
          <div className="mt-2 flex gap-2">
            <Button
              type="button"
              size="sm"
              variant="ghost"
              className="flex-1"
              disabled={autofitting}
              onClick={() => {
                setOpen(false);
                setPrompt("");
              }}
            >
              Cancel
            </Button>
            <Button
              type="button"
              size="sm"
              className="flex-1"
              disabled={autofitting || prompt.trim().length === 0}
              onClick={() => onAutoFit(prompt.trim())}
            >
              {autofitting ? (
                <Loader2 className="h-4 w-4 animate-spin" />
              ) : (
                <Sparkles className="h-4 w-4 text-blue-600" />
              )}
              AI Editor
            </Button>
          </div>
        </div>
      ) : null}
      {!open ? (
        <Button
          type="button"
          variant="outline"
          className="w-full"
          onClick={() => setOpen(true)}
        >
          <Sparkles className="h-4 w-4 text-blue-600" />
          Polish with AI
        </Button>
      ) : null}
      <Button
        type="button"
        onClick={onPrint}
        className={cn("w-full", !open && "mt-2")}
      >
        <Printer className="h-4 w-4" />
        Print / Save as PDF
      </Button>
      <p className="mt-2 text-xs leading-relaxed text-muted-foreground">
        Click any line to edit. Hover an entry or bullet to remove it (your
        profile keeps everything).
      </p>
    </div>
  );
}

/** Green chip — click flashes every CV spot where the keyword (or any of
 *  its aliases) appears. Nice-to-haves use a lighter green. */
function MatchedChip({
  kw,
  optional = false,
  onHighlight,
}: {
  kw: Keyword;
  optional?: boolean;
  onHighlight: (kw: Keyword) => void;
}) {
  return (
    <button
      type="button"
      onClick={() => onHighlight(kw)}
      title={optional ? "Nice to have — show on the CV" : "Show on the CV"}
      className={cn(
        "cursor-pointer inline-flex items-center gap-1.5 rounded-full py-1 pl-2.5 pr-3 text-[13px] transition-colors",
        optional
          ? "border border-emerald-100 bg-emerald-50/60 text-emerald-600 hover:bg-emerald-100 dark:border-emerald-950 dark:bg-emerald-950/40 dark:text-emerald-400 dark:hover:bg-emerald-900/60"
          : "border border-emerald-200 bg-emerald-50 text-emerald-800 hover:bg-emerald-100 dark:border-emerald-900 dark:bg-emerald-950 dark:text-emerald-300 dark:hover:bg-emerald-900",
      )}
    >
      <Check className="h-3 w-3" />
      {kw.term}
    </button>
  );
}

// ===== Keyword chip (required = red, optional = orange): quick add / navigate =====

function KeywordChip({
  kw,
  tone,
  targets,
  categories,
  onQuickAdd,
  onNavigate,
}: {
  kw: Keyword;
  tone: "red" | "orange";
  targets: { id: string; label: string }[];
  categories: { id: string; label: string }[];
  onQuickAdd: (categoryId: string) => void;
  onNavigate: (targetId: string) => void;
}) {
  const [open, setOpen] = useState(false);
  const close = () => setOpen(false);

  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger asChild>
        <button
          type="button"
          className={cn(
            "inline-flex items-center gap-1.5 rounded-full border py-1 pl-2.5 pr-3 text-[13px] transition-colors",
            tone === "orange"
              ? "border-orange-200 bg-orange-50 text-orange-800 hover:bg-orange-100 dark:border-orange-900 dark:bg-orange-950 dark:text-orange-300 dark:hover:bg-orange-900"
              : "border-red-200 bg-red-50 text-red-800 hover:bg-red-100 dark:border-red-900 dark:bg-red-950 dark:text-red-300 dark:hover:bg-red-900",
          )}
        >
          {kw.term}
        </button>
      </PopoverTrigger>
      <PopoverContent align="start" className="w-80 space-y-4">
        <p className="text-sm font-medium">{kw.term}</p>

        {/* 1 — Quick add to skills (client-side, 0 tokens) */}
        <div>
          <p className="text-xs font-medium text-muted-foreground">
            Quick add to skills
          </p>
          <div className="mt-1.5 flex flex-wrap gap-1.5">
            {categories.map((c) => (
              <button
                key={c.id}
                type="button"
                onClick={() => {
                  onQuickAdd(c.id);
                  toast("Added to skills", {
                    description: `${kw.term} → ${c.label}. It's added to your CV instantly.`,
                  });
                  close();
                }}
                className="rounded-md border border-border px-2 py-1 text-xs transition-colors hover:bg-muted"
              >
                {c.label}
              </button>
            ))}
          </div>
        </div>

        {/* 2 — Manual target navigation (client-side, 0 tokens) */}
        <div>
          <p className="text-xs font-medium text-muted-foreground">
            Or edit a specific section manually
          </p>
          <div className="mt-1.5 flex flex-wrap gap-1.5">
            {targets.map((t) => (
              <button
                key={t.id}
                type="button"
                onClick={() => {
                  onNavigate(t.id);
                  close();
                }}
                className="max-w-full truncate rounded-md border border-border px-2 py-1 text-xs transition-colors hover:bg-muted"
              >
                {t.label}
              </button>
            ))}
          </div>
        </div>
      </PopoverContent>
    </Popover>
  );
}
