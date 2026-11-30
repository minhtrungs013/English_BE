/**
 * "Word form" questions from a word family (TOEIC Part 5 style): an example sentence of one family member
 * with that member blanked out and another member as the hint, e.g. "The ___ (decide) was announced yesterday."
 * Pure functions, no Nest / Mongoose, so they can be tested offline.
 */

/** The fields of a family member this needs (FamilyMember from ./family fits). */
export interface WordFormMember {
  word: string;
  pos: string;
  vi?: string;
  ex?: string;
}

export interface WordForm {
  /** The example sentence with the answer blanked as "___", followed by " (hint word)". */
  prompt: string;
  /** The answer's part of speech, lower case ("noun") — the key clue. */
  pos: string;
  /** The answer exactly as it appears in the example sentence. */
  answer: string;
  /** The family member the hint word comes from. */
  hint: string;
  /** "decide (v) → decision (n) → decisive (adj) → decisively (adv)". */
  family: string;
  /** The answer member's Vietnamese meaning. */
  vi: string;
}

const POS_SHORT: Record<string, string> = { Noun: 'n', Verb: 'v', Adjective: 'adj', Adverb: 'adv' };

function escapeRegex(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/** "decide (v) → decision (n) → decisive (adj) → decisively (adv)" (members with pos Other have no tag). */
export function familyLine(family: WordFormMember[]): string {
  return family.map((m) => (POS_SHORT[m.pos] ? m.word + ' (' + POS_SHORT[m.pos] + ')' : m.word)).join(' → ');
}

/** Where the member's own word appears in its example as a whole word (case-insensitive), or null. */
function findIn(m: WordFormMember): { index: number; text: string } | null {
  const word = m.word.trim();
  if (!m.ex || !word) return null;
  const re = new RegExp("(?<![\\p{L}\\p{N}'’-])" + escapeRegex(word) + "(?![\\p{L}\\p{N}'’-])", 'iu');
  const r = re.exec(m.ex);
  return r ? { index: r.index, text: r[0] } : null;
}

/** The hint for a member: another member of the family, preferring the verb, else the shortest. */
function hintFor(family: WordFormMember[], m: WordFormMember): string | null {
  const others = family.filter((o) => o !== m && o.word.trim() && o.word.trim().toLowerCase() !== m.word.trim().toLowerCase());
  if (!others.length) return null;
  const verb = others.find((o) => o.pos === 'Verb');
  return (verb ?? [...others].sort((a, b) => a.word.trim().length - b.word.trim().length)[0]).word.trim();
}

/** Members a word-form question can be made about (their example contains them, and there is a different hint word). */
export function usableMembers(family: WordFormMember[] | undefined | null): WordFormMember[] {
  if (!Array.isArray(family) || family.length < 2) return [];
  return family.filter((m) => {
    const found = findIn(m);
    const hint = hintFor(family, m);
    return !!found && !!hint && hint.toLowerCase() !== found.text.toLowerCase();
  });
}

/**
 * A word-form question from a family, or null when no member is usable.
 * `random` picks among the usable members (default Math.random).
 */
export function wordFormQuestion(family: WordFormMember[] | undefined | null, random: () => number = Math.random): WordForm | null {
  const usable = usableMembers(family);
  if (!usable.length) return null;
  const m = usable[Math.min(usable.length - 1, Math.floor(random() * usable.length))];
  const found = findIn(m)!;
  const hint = hintFor(family!, m)!;
  const ex = m.ex!;
  return {
    prompt: ex.slice(0, found.index) + '___ (' + hint + ')' + ex.slice(found.index + found.text.length),
    pos: m.pos.toLowerCase(),
    answer: found.text,
    hint,
    family: familyLine(family!),
    vi: (m.vi ?? '').trim()
  };
}

/** A key that is the same for the same family whichever member it is stored on. */
export function familyKey(family: WordFormMember[]): string {
  return family.map((m) => m.word.trim().toLowerCase()).sort().join('|');
}

/** A word-form question for a word being learned: typed, or multiple choice among the family's forms. */
export interface LearnedWordForm extends WordForm {
  /** Multiple choice: the family's forms (the answer among them, 3–4 of them); [] = type the answer. */
  choices: string[];
}

/**
 * A word-form question that only asks to type a form the learner has learned: `word` itself (the word being learned)
 * or one of `known` (words learned before, lower case). A form not learned yet is asked as multiple choice among the
 * family's forms (no hint in brackets: the choices show the forms), so it can be answered from the sentence's grammar.
 * Typed questions come first when both kinds are possible, about half the time. Null when the family gives neither.
 * `ownEx`: the word's own example, used when its entry in the family has none.
 */
export function learnedWordForm(
  family: WordFormMember[] | undefined | null, word: string, known: Set<string>, random: () => number = Math.random, ownEx = ''
): LearnedWordForm | null {
  const self0 = word.trim().toLowerCase();
  // The word's own family entry without an example: its example sentence is used.
  if (ownEx && Array.isArray(family)) family = family.map((m) => (m.word.trim().toLowerCase() === self0 && !findIn(m) ? { ...m, ex: ownEx } : m));
  const usable = usableMembers(family);
  if (!usable.length) return null;
  const self = word.trim().toLowerCase();
  const learned = usable.filter((m) => { const k = m.word.trim().toLowerCase(); return k === self || known.has(k); });
  const forms = [...new Set(family!.map((m) => m.word.trim()).filter(Boolean))];
  // Multiple choice needs at least 3 different forms to choose from.
  const others = forms.length >= 3 ? usable.filter((m) => !learned.includes(m)) : [];
  const pick = <T,>(a: T[]) => a[Math.min(a.length - 1, Math.floor(random() * a.length))];
  const typed = learned.length && (!others.length || random() < 0.5);
  if (!typed && !others.length) return null;
  const m = typed ? pick(learned) : pick(others);
  const found = findIn(m)!;
  const ex = m.ex!;
  const base = { pos: m.pos.toLowerCase(), answer: found.text, family: familyLine(family!), vi: (m.vi ?? '').trim() };
  if (typed) {
    const hint = hintFor(family!, m)!;
    return { ...base, hint, prompt: ex.slice(0, found.index) + '___ (' + hint + ')' + ex.slice(found.index + found.text.length), choices: [] };
  }
  // The answer as written in the sentence, with up to 3 other forms of the family.
  // At the start of the sentence the answer is capitalised: the other choices are too, so it doesn't stand out.
  const upper = found.text[0] !== found.text[0].toLowerCase();
  const wrong = forms.filter((f) => f.toLowerCase() !== found.text.toLowerCase()).map((f) => (upper ? f[0].toUpperCase() + f.slice(1) : f));
  const choices = [found.text, ...[...wrong].sort(() => random() - 0.5).slice(0, 3)].sort(() => random() - 0.5);
  return { ...base, hint: '', prompt: ex.slice(0, found.index) + '___' + ex.slice(found.index + found.text.length), choices };
}
