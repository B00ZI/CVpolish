"use client";

import { useEffect, useRef, useState } from "react";
import { Loader2, Sparkles } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Textarea } from "@/components/ui/textarea";
import { toast } from "sonner";
import { cn } from "@/lib/utils";
import type { MasterProfile } from "@/lib/types";
import { profileCompleteness } from "@/lib/completeness";
import {
  clearProfile,
  emptyProfile,
  fillProfileFromText,
  loadProfile,
  saveProfile,
} from "@/lib/profile-store";
import { mergeProfile } from "@/lib/profile-merge";
import { ApiError, errMsg } from "@/lib/api";
import { AiActivity, type AiActivityState } from "@/components/ai-activity";
import { ThemeToggle } from "@/components/theme-toggle";
import { BackLink, TopBar } from "@/components/top-bar";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import {
  CertificationsSection,
  ContactSection,
  EducationSection,
  ExperienceSection,
  ProjectsSection,
  SkillsSection,
  SummarySection,
} from "./profile-sections";

const SECTIONS = [
  { id: "contact", label: "Contact" },
  { id: "summary", label: "Summary" },
  { id: "skills", label: "Technical skills" },
  { id: "experience", label: "Experience" },
  { id: "projects", label: "Projects" },
  { id: "education", label: "Education" },
  { id: "certifications", label: "Certifications" },
] as const;

export type Update = (fn: (p: MasterProfile) => MasterProfile) => void;

export function ProfileEditor() {
  const [profile, setProfile] = useState<MasterProfile>(emptyProfile);
  const [active, setActive] = useState<string>("contact");
  const [confirmReset, setConfirmReset] = useState(false);
  const [loaded, setLoaded] = useState(false);
  const [fillText, setFillText] = useState("");
  const [filling, setFilling] = useState(false);
  const [activity, setActivity] = useState<AiActivityState | null>(null);
  const firstSave = useRef(true);
  const editedBeforeLoad = useRef(false);
  const skipNextSave = useRef(false);

  // Load the profile after mount (avoids hydration mismatch).
  useEffect(() => {
    let alive = true;
    loadProfile()
      .then((p) => {
        if (!alive) return;
        // Don't overwrite edits the owner made while the GET was in flight.
        if (!editedBeforeLoad.current) setProfile(p);
        else firstSave.current = false;
        setLoaded(true);
      })
      .catch((e) => {
        if (!alive) return;
        setLoaded(true);
        toast.error("Can't reach the backend", { description: errMsg(e) });
      });
    return () => {
      alive = false;
    };
  }, []);

  // Autosave: debounced PUT of the whole profile.
  useEffect(() => {
    if (!loaded) return;
    if (skipNextSave.current) {
      skipNextSave.current = false;
      return;
    }
    if (firstSave.current) {
      firstSave.current = false;
      return;
    }
    const t = setTimeout(() => {
      saveProfile(profile).catch((e) =>
        toast.error("Couldn't save your profile", { description: errMsg(e) }),
      );
    }, 500);
    return () => clearTimeout(t);
  }, [profile, loaded]);

  // Scroll-spy for the side nav.
  useEffect(() => {
    const els = SECTIONS.map((s) => document.getElementById(s.id)).filter(
      Boolean,
    ) as HTMLElement[];
    const obs = new IntersectionObserver(
      (entries) => {
        const visible = entries
          .filter((e) => e.isIntersecting)
          .sort(
            (a, b) => a.boundingClientRect.top - b.boundingClientRect.top,
          );
        if (visible[0]) setActive(visible[0].target.id);
      },
      { rootMargin: "-96px 0px -55% 0px", threshold: 0 },
    );
    els.forEach((el) => obs.observe(el));
    return () => obs.disconnect();
  }, []);

  const update: Update = (fn) => {
    if (!loaded) editedBeforeLoad.current = true;
    setProfile((p) => fn(p));
  };

  const completeness = profileCompleteness(profile);

  async function reset() {
    try {
      const fresh = await clearProfile();
      skipNextSave.current = true; // don't immediately re-create an empty row
      setProfile(fresh);
      setConfirmReset(false);
      toast.success("Profile deleted", {
        description: "All profile data was removed. Saved CVs are untouched.",
      });
    } catch (e) {
      toast.error("Delete failed", { description: errMsg(e) });
    }
  }

  async function fillFromText() {
    if (!loaded || filling || !fillText.trim()) return;
    setFilling(true);
    setActivity({
      phase: "loading",
      title: "Filling your profile…",
      detail: "Free models can take a minute.",
    });
    try {
      const result = await fillProfileFromText(fillText.trim());
      const merged = mergeProfile(profile, result.profile);
      setProfile(merged.profile);
      setFillText("");
      setActivity({
        phase: "success",
        title: "Profile filled",
        detail: merged.added
          ? `${merged.added} new details added — saving now.`
          : "Nothing new found in that text.",
        events: result.aiEvents,
      });
    } catch (e) {
      setActivity({
        phase: "error",
        title: "Couldn't fill your profile",
        detail: errMsg(e),
        events: e instanceof ApiError ? e.events : [],
      });
    } finally {
      setFilling(false);
    }
  }

  return (
    <div className="min-h-screen">
      {/* Top bar */}
      <TopBar
        left={
          <>
            <BackLink href="/">Home</BackLink>
            <span className="text-sm font-medium">Profile</span>
          </>
        }
        right={
          <>
            <Button
              variant="ghost"
              size="sm"
              className="text-xs text-muted-foreground hover:text-destructive"
              onClick={() => setConfirmReset(true)}
            >
              Delete profile
            </Button>
            <ThemeToggle />
          </>
        }
      />

      {/* Mobile section nav */}
      <nav className="no-scrollbar sticky top-14 z-30 flex gap-1 overflow-x-auto border-b border-border bg-background/90 px-4 py-2 backdrop-blur md:hidden">
        {SECTIONS.map((s) => (
          <a
            key={s.id}
            href={`#${s.id}`}
            className={cn(
              "whitespace-nowrap rounded-full px-3 py-1 text-sm transition-colors",
              active === s.id
                ? "bg-muted font-medium text-foreground"
                : "text-muted-foreground",
            )}
          >
            {s.label}
          </a>
        ))}
      </nav>

      <div className="mx-auto flex max-w-5xl gap-12 px-6 pb-24 pt-10">
        {/* Sticky side nav */}
        <aside className="hidden w-48 shrink-0 md:block">
          <nav className="sticky top-24 space-y-4">
            <div>
              <p className="text-xs text-muted-foreground">Profile complete</p>
              <p className="mt-1 text-2xl font-medium tracking-tight">
                {completeness}%
              </p>
              <div className="mt-2 h-1 overflow-hidden rounded-full bg-muted">
                <div
                  className="h-full rounded-full bg-foreground transition-all duration-500"
                  style={{ width: `${completeness}%` }}
                />
              </div>
            </div>
            <div className="space-y-0.5 border-t border-border pt-4">
              {SECTIONS.map((s) => (
                <a
                  key={s.id}
                  href={`#${s.id}`}
                  className={cn(
                    "block rounded-md px-2 py-1.5 text-sm transition-colors",
                    active === s.id
                      ? "bg-muted font-medium text-foreground"
                      : "text-muted-foreground hover:text-foreground",
                  )}
                >
                  {s.label}
                </a>
              ))}
            </div>
          </nav>
        </aside>

        {/* Form */}
        <main className="min-w-0 flex-1 md:max-w-2xl">
          <header className="mb-2">
            <h1 className="text-2xl font-medium tracking-tight">
              Your CV database
            </h1>
            <p className="mt-1.5 text-sm text-muted-foreground">
              Everything here feeds every tailored CV. One profile — the AI
              translates a finished CV to French when you need it.
            </p>
          </header>

          <section className="mb-6 rounded-xl border border-border bg-card p-5">
            <div className="flex flex-wrap items-start justify-between gap-2">
              <div>
                <h2 className="text-base font-medium">Fill from text</h2>
                <p className="mt-0.5 text-xs text-muted-foreground">
                  Paste text from your CV — AI fills only the fields you have
                  left empty. Nothing already saved is overwritten.
                </p>
              </div>
              <Button
                type="button"
                size="sm"
                disabled={!loaded || filling || !fillText.trim()}
                onClick={fillFromText}
                className="shrink-0"
              >
                {filling ? (
                  <Loader2 className="h-3.5 w-3.5 animate-spin" />
                ) : (
                  <Sparkles className="h-3.5 w-3.5 text-blue-600" />
                )}
                {filling ? "Filling…" : "Fill with AI"}
              </Button>
            </div>
            <Textarea
              value={fillText}
              onChange={(e) => setFillText(e.target.value)}
              disabled={filling}
              rows={5}
              placeholder="Paste your CV text here — contact details, summary, experience, projects, skills, education…"
              className="mt-3 text-[13px] leading-relaxed"
            />
          </section>

          <ContactSection profile={profile} update={update} />
          <SummarySection profile={profile} update={update} />
          <SkillsSection profile={profile} update={update} />
          <ExperienceSection profile={profile} update={update} />
          <ProjectsSection profile={profile} update={update} />
          <EducationSection profile={profile} update={update} />
          <CertificationsSection profile={profile} update={update} />

          <footer className="border-t border-border pt-6 text-xs text-muted-foreground">
            Autosaves to your profile — every change is stored a moment after
            you stop typing.
          </footer>
        </main>
      </div>

      {/* Delete confirmation */}
      <Dialog open={confirmReset} onOpenChange={setConfirmReset}>
        <DialogContent className="sm:max-w-md">
          <DialogHeader>
            <DialogTitle>Delete your whole profile?</DialogTitle>
            <DialogDescription>
              This permanently erases your contact details, summary, skills,
              experience, projects, education and certifications. Your saved
              CVs are not deleted. This cannot be undone.
            </DialogDescription>
          </DialogHeader>
          <DialogFooter>
            <Button variant="outline" onClick={() => setConfirmReset(false)}>
              Keep my profile
            </Button>
            <Button variant="destructive" onClick={reset}>
              Delete profile
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      <AiActivity state={activity} onClose={() => setActivity(null)} />
    </div>
  );
}
