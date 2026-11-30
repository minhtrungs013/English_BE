/** Lower-case, trimmed, straight quotes, single spaces, no punctuation around it. */
export function normalizeAnswer(s: string): string {
  return s.toLowerCase().replace(/[‘’]/g, "'").replace(/[“”]/g, '"').replace(/\s+/g, ' ').trim().replace(/^[^\p{L}\p{N}]+|[^\p{L}\p{N}]+$/gu, '');
}

/** A typed or chosen answer is right: it matches the answer or one of the other accepted answers. */
export function isRightAnswer(given: string, answer: string, accept: string[] = []): boolean {
  const a = normalizeAnswer(given ?? '');
  return !!a && [answer, ...accept].some((x) => normalizeAnswer(x) === a);
}
