import type { SupabaseClient } from "@supabase/supabase-js";

/**
 * Evaluations held for review (held_for_review = true, migration 20261130000002) are shown only to the
 * evaluation's own team and admins until released. Logged-in reads are filtered by RLS; the service-role
 * (admin) client bypasses RLS, so createAdminClient() applies this filter to every select of an evaluation
 * table or view, including embedded ones (e.g. episodes(episodic_evaluations(...))).
 *
 *   "hidden" (default)  held rows are left out
 *   { role, team_id }   the viewer: their own team's held rows are kept (all of them for admins)
 *   "all"               nothing is left out (existence checks, e.g. one evaluation per team)
 */
export type HeldVisibility = "hidden" | "all" | { role?: string | null; team_id?: string | null };

const TABLES = new Set(["episodic_evaluations", "evaluator_forms", "episodic_evaluations_with_type", "call_report_evaluations_with_type"]);
const EMBEDDED = new Set(["episodic_evaluations", "evaluator_forms"]);

/** PostgREST filter that keeps what the viewer may see, or null to keep everything */
function heldFilter(v: HeldVisibility): string | null {
  if (v === "all" || (v !== "hidden" && v.role === "admin")) return null;
  const team = v === "hidden" ? null : v.team_id;
  return team ? `held_for_review.eq.false,team_id.eq.${team}` : "held_for_review.eq.false";
}

/** Paths ("episodes.episodic_evaluations", by alias where one is given) of the evaluation tables embedded in a select */
export function heldEmbedPaths(columns: string): string[] {
  const paths: string[] = [];
  const stack: string[] = [];
  let token = "";
  for (const ch of columns) {
    if (ch === "(") {
      const spec = token.trim().replace(/^\.\.\./, "");
      const [alias, target] = spec.includes(":") ? spec.split(":") : [null, spec];
      const table = target.split("!")[0].trim();
      stack.push((alias ?? table).trim());
      if (EMBEDDED.has(table)) paths.push(stack.join("."));
      token = "";
    } else if (ch === ")") {
      stack.pop();
      token = "";
    } else if (ch === ",") {
      token = "";
    } else {
      token += ch;
    }
  }
  return paths;
}

export function filterHeldForReview<T extends SupabaseClient<any, any, any>>(client: T, visibility: HeldVisibility): T {
  const filter = heldFilter(visibility);
  if (!filter) return client;
  const from = client.from.bind(client);
  (client as any).from = (relation: string) => {
    const query: any = from(relation);
    const select = query.select.bind(query);
    query.select = (columns = "*", options?: any) => {
      const builder = select(columns, options);
      if (TABLES.has(relation)) builder.or(filter);
      for (const path of heldEmbedPaths(columns)) builder.or(filter, { referencedTable: path });
      return builder;
    };
    return query;
  };
  return client;
}
