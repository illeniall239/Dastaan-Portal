import { describe, it, expect } from "vitest";
import { createClient } from "@supabase/supabase-js";
import { filterHeldForReview, heldEmbedPaths } from "@/lib/evaluations/held-for-review";

const client = (v: Parameters<typeof filterHeldForReview>[1]) =>
  filterHeldForReview(createClient("http://localhost:54321", "key"), v);
// The query string a select would send (nothing is fetched)
const url = (b: any) => decodeURIComponent((b as any).url.search);

describe("held-for-review filter on the admin client", () => {
  it("finds embedded evaluation tables by path and alias", () => {
    expect(heldEmbedPaths("id, evaluator:users!evaluator_id(name)")).toEqual([]);
    expect(heldEmbedPaths("id, episodic_evaluations(episode_id, evaluator:users(name))")).toEqual(["episodic_evaluations"]);
    expect(heldEmbedPaths("id, episodes(id, evals:episodic_evaluations!inner(id))")).toEqual(["episodes.evals"]);
    expect(heldEmbedPaths("id, cr:call_reports(evaluator_forms!left(id), x:users(id))")).toEqual(["cr.evaluator_forms"]);
  });

  it("hides held rows by default, keeps the viewer's team's, keeps all for admins and 'all'", () => {
    expect(url(client("hidden").from("episodic_evaluations").select("id"))).toContain("or=(held_for_review.eq.false)");
    expect(url(client({ role: "programmer", team_id: "t1" }).from("evaluator_forms").select("id")))
      .toContain("or=(held_for_review.eq.false,team_id.eq.t1)");
    expect(url(client({ role: "admin", team_id: null }).from("episodic_evaluations").select("id"))).not.toContain("held_for_review");
    expect(url(client("all").from("episodic_evaluations_with_type").select("id"))).not.toContain("held_for_review");
    expect(url(client("hidden").from("call_report_evaluations_with_type").select("id", { count: "exact", head: true })))
      .toContain("held_for_review.eq.false");
  });

  it("filters embedded evaluations and leaves other tables and writes alone", () => {
    const q = url(client("hidden").from("episodes").select("id, evals:episodic_evaluations(id)"));
    expect(q).toContain("evals.or=(held_for_review.eq.false)");
    expect(q).not.toMatch(/(^|&)or=/);
    expect(url(client("hidden").from("users").select("id"))).not.toContain("held_for_review");
    expect(url(client("hidden").from("episodic_evaluations").update({ decision: "approve" }).eq("id", "x").select("id")))
      .not.toContain("held_for_review");
  });
});
