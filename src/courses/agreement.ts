/**
 * Subject–verb agreement after an indefinite pronoun: "everyone / someone / nobody / each … / every …" take a singular
 * verb ("everyone was taking", not "everyone were taking"). AI sometimes gets this wrong in tense questions, so its
 * questions are fixed and a question written by hand with the mistake is refused.
 */
const SINGULAR_SUBJECT = /\b(everyone|everybody|someone|somebody|no one|nobody|anyone|anybody|everything|something|nothing|anything|each\s+[a-z]+|every\s+[a-z]+)\s*$/i;
const TO_SINGULAR: Record<string, string> = {
  were: 'was', are: 'is', have: 'has', do: 'does', "weren't": "wasn't", "aren't": "isn't", "haven't": "hasn't", "don't": "doesn't"
};
const FIRST = /^(were|are|have|do|weren't|aren't|haven't|don't)\b/i;

/** The subject right before the blank ("everyone"), when it takes a singular verb; '' otherwise. */
export function singularSubject(prompt: string): string {
  const at = prompt.indexOf('___');
  if (at < 0) return '';
  const m = SINGULAR_SUBJECT.exec(prompt.slice(0, at));
  return m ? m[1].replace(/\s+/g, ' ') : '';
}

/** A verb phrase made singular ("were taking" → "was taking"), or the same text when its first word isn't plural. */
export function toSingular(verb: string): string {
  return verb.replace(FIRST, (w) => {
    const s = TO_SINGULAR[w.toLowerCase()] ?? w;
    return w[0] === w[0].toUpperCase() ? s[0].toUpperCase() + s.slice(1) : s;
  });
}

/** The problem with a question's answer, in English for the owner, or '' when there is none. */
export function agreementProblem(prompt: string, answer: string): string {
  const subject = singularSubject(prompt);
  if (!subject || !FIRST.test(answer.trim())) return '';
  return '“' + subject + '” takes a singular verb: “' + toSingular(answer.trim()) + '”, not “' + answer.trim() + '”.';
}

/** A tense question with its answer, other answers and choices made to agree with a singular subject (AI drafts). */
export function fixAgreement<T extends { prompt: string; answer: string; accept?: string[]; choices?: string[] }>(q: T): T {
  if (!agreementProblem(q.prompt, q.answer)) return q;
  const choices = q.choices ? [...new Set(q.choices.map(toSingular))] : q.choices;
  return {
    ...q,
    answer: toSingular(q.answer),
    ...(q.accept ? { accept: [...new Set(q.accept.map(toSingular))] } : {}),
    // Wrong choices agree too, so the right one can't be told apart by agreement alone (4 different ones kept when possible).
    ...(choices && choices.length === q.choices!.length ? { choices } : {})
  };
}
