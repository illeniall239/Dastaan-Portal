/**
 * A team's "episodes evaluated" count is the number of distinct episodes its members evaluated (any version),
 * not rows or versions: the original and its revisions graded by the team count as one episode, and a version
 * graded by a member and the head (e.g. Ammar's own entry + Humera's imported one) is one too. The management
 * dashboard's Evaluations cards count the same way ("done" of the total episodes).
 */
type VersionRow = { episode_id: string; revision_id: string | null };

export const versionKey = (r: VersionRow) => `${r.episode_id}:${r.revision_id ?? ""}`;

export const countEpisodes = (rows: { episode_id: string }[]) => new Set(rows.map((r) => r.episode_id)).size;

/** Across teams: one per (evaluator's team, episode). Rows carry the evaluation's stamped team_id. */
export const countTeamEpisodes = (rows: { episode_id: string; team_id: string | null }[]) =>
  new Set(rows.map((r) => `${r.team_id ?? ""}:${r.episode_id}`)).size;

/** One evaluation per version for a team: the head's, otherwise the latest given. */
export function pickPerVersion<T extends VersionRow & { evaluator_id: string; submitted_at?: string | null; created_at?: string | null }>(
  rows: T[],
  heads: Set<string>
): T[] {
  const given = (r: T) => r.submitted_at ?? r.created_at ?? "";
  const byVersion = new Map<string, T>();
  for (const r of rows) {
    const key = versionKey(r);
    const cur = byVersion.get(key);
    const better = !cur
      || (heads.has(r.evaluator_id) && !heads.has(cur.evaluator_id))
      || (heads.has(r.evaluator_id) === heads.has(cur.evaluator_id) && given(r) > given(cur));
    if (better) byVersion.set(key, r);
  }
  return [...byVersion.values()];
}
