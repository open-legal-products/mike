/**
 * Keyword search over skills, used by `list_skills` when the model
 * passes a query.
 *
 * Plain Okapi BM25 over each skill's title and summary. It needs no model
 * download, native runtime or index build, gives the same order for the same
 * input, and in an external routing evaluation over the mike-workflows
 * library it shortlisted the right skill as often as embedding search.
 */

const K1 = 1.5;
const B = 0.75;
const SUMMARY_CHARS = 300;

const STOPWORDS = new Set([
  "a", "an", "and", "the", "of", "to", "for", "in", "on", "with", "my", "me",
  "i", "is", "are", "be", "this", "that", "it", "by", "or", "at", "from", "as",
  "please", "can", "you", "help", "need", "want", "our", "we", "do", "how",
]);

export type SearchableSkill = { id: string; title: string; summary: string };

export function tokenize(text: string): string[] {
  return (text.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? []).filter(
    (token) => !STOPWORDS.has(token),
  );
}

/**
 * The opening of a skill's instructions, stripping a leading heading only
 * when it duplicates the skill title, as a short description. Installed
 * skills store only the instruction body, not the SKILL.md `description`.
 */
export function skillSummary(skillMd: string, title?: string): string {
  let body = skillMd;
  const heading = skillMd.match(/^\s*(#+)[ \t]*([^\r\n]*?)(?:[ \t]+#+)?[ \t]*(?:\r?\n|$)/);
  if (heading) {
    const normalizedHeading = heading[2].replace(/\s+/g, " ").toLowerCase();
    const isDuplicateTitle =
      title !== undefined
        ? normalizedHeading === title.trim().replace(/\s+/g, " ").toLowerCase()
        : heading[1] === "#";
    if (isDuplicateTitle) {
      body = skillMd.slice(heading[0].length);
    }
  }
  return body.replace(/\s+/g, " ").trim().slice(0, SUMMARY_CHARS);
}

/**
 * Ranks skills against a query with BM25 (k1 = 1.5, b = 0.75). Returns
 * at most `limit` skills with a positive score, best first, ties broken
 * by id. A query with no matching terms returns an empty list.
 */
export function rankSkills(
  query: string,
  skills: SearchableSkill[],
  limit = 5,
): { id: string; score: number }[] {
  const queryTerms = [...new Set(tokenize(query))];
  if (!queryTerms.length || !skills.length) return [];

  const docs = skills.map((skill) => {
    const tokens = tokenize(`${skill.title} ${skill.summary}`);
    const counts = new Map<string, number>();
    for (const token of tokens) counts.set(token, (counts.get(token) ?? 0) + 1);
    return { id: skill.id, length: tokens.length, counts };
  });
  const avgLength = docs.reduce((sum, doc) => sum + doc.length, 0) / docs.length || 1;

  const idf = new Map<string, number>();
  for (const term of queryTerms) {
    const df = docs.filter((doc) => doc.counts.has(term)).length;
    idf.set(term, Math.log(1 + (docs.length - df + 0.5) / (df + 0.5)));
  }

  return docs
    .map((doc) => {
      let score = 0;
      for (const term of queryTerms) {
        const tf = doc.counts.get(term) ?? 0;
        if (!tf) continue;
        score +=
          (idf.get(term) ?? 0) *
          ((tf * (K1 + 1)) / (tf + K1 * (1 - B + (B * doc.length) / avgLength)));
      }
      return { id: doc.id, score };
    })
    .filter((result) => result.score > 0)
    .sort((a, b) => b.score - a.score || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))
    .slice(0, limit);
}
