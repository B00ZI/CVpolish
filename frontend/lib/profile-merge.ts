import type { MasterProfile } from "./types";

type ContactKey = keyof MasterProfile["contact"];

const CONTACT_KEYS: ContactKey[] = [
  "fullName", "targetTitle", "phone", "email", "city",
  "github", "linkedin", "portfolio",
];

const empty = (v: unknown) =>
  v === undefined || v === null || (typeof v === "string" && !v.trim());
const text = (v: unknown) => (typeof v === "string" ? v.trim() : "");
const norm = (v: unknown) => text(v).toLowerCase();
const nextId = (prefix: string) =>
  `${prefix}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 7)}`;

function addMissing<T extends { id: string }>(
  current: T[],
  incoming: T[],
  key: (item: T) => string,
  prefix: string,
): { items: T[]; added: number } {
  const items = [...current];
  const seen = new Set(current.map(key));
  let added = 0;
  for (const item of incoming) {
    const k = key(item);
    if (!k || seen.has(k)) continue;
    items.push({ ...item, id: nextId(prefix) });
    seen.add(k);
    added += 1;
  }
  return { items, added };
}

/** Merge an AI extraction into the current profile: existing values always
 *  win; only empty fields and genuinely new entries/skills are added. */
export function mergeProfile(
  current: MasterProfile,
  extracted: MasterProfile,
): { profile: MasterProfile; added: number } {
  let added = 0;

  const contact = { ...current.contact };
  for (const key of CONTACT_KEYS) {
    const value = extracted.contact[key];
    if (empty(contact[key]) && typeof value === "string" && value.trim()) {
      (contact as Record<string, unknown>)[key] = value.trim();
      added += 1;
    }
  }

  const summary = current.summary.trim()
    ? current.summary
    : text(extracted.summary) || current.summary;
  if (!current.summary.trim() && summary) added += 1;

  const skillGroups = current.skillGroups.map((g) => ({
    ...g,
    skills: [...g.skills],
  }));
  const seenSkills = new Set(skillGroups.flatMap((g) => g.skills.map(norm)));
  for (const group of extracted.skillGroups ?? []) {
    const skills = (group.skills ?? []).map(text).filter(Boolean);
    if (!skills.length || !text(group.category)) continue;
    let target = skillGroups.find((g) => norm(g.category) === norm(group.category));
    if (!target) {
      target = { id: nextId("sg"), category: text(group.category), skills: [] };
      skillGroups.push(target);
    }
    for (const skill of skills) {
      if (seenSkills.has(norm(skill))) continue;
      target.skills.push(skill);
      seenSkills.add(norm(skill));
      added += 1;
    }
  }

  const exp = addMissing(
    current.experience,
    extracted.experience ?? [],
    (e) => [norm(e.jobTitle), norm(e.company), norm(e.startDate)].join("|"),
    "exp",
  );
  const prj = addMissing(
    current.projects,
    extracted.projects ?? [],
    (p) => norm(p.name),
    "prj",
  );
  const edu = addMissing(
    current.education,
    extracted.education ?? [],
    (e) => [norm(e.degree), norm(e.university), norm(e.graduationYear)].join("|"),
    "edu",
  );
  const cert = addMissing(
    current.certifications,
    extracted.certifications ?? [],
    (c) => [norm(c.name), norm(c.issuer), norm(c.year)].join("|"),
    "cert",
  );
  added += exp.added + prj.added + edu.added + cert.added;

  return {
    profile: {
      ...current,
      contact,
      summary,
      skillGroups,
      experience: exp.items,
      projects: prj.items,
      education: edu.items,
      certifications: cert.items,
    },
    added,
  };
}
