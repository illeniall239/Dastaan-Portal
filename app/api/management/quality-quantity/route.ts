import { NextResponse } from "next/server";
import { createAdminClient } from "@/lib/supabase/admin";
import { requireApiAuth } from "@/lib/api/auth";
import { fetchAll } from "@/lib/supabase/fetch-all";
import { getProjectRatings } from "@/lib/management/project-ratings-server";

export const dynamic = "force-dynamic";

function median(arr: number[]): number {
  if (arr.length === 0) return 0;
  const sorted = [...arr].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 0
    ? (sorted[mid - 1] + sorted[mid]) / 2
    : sorted[mid];
}

export async function GET() {
  const auth = await requireApiAuth(["management", "management_viewer"]);
  if (!auth.success) return auth.response;

  try {

    const admin = createAdminClient();

    const [{ data: callReports }, episodes, { data: teams }, { overall, counted }] =
      await Promise.all([
        admin.from("call_reports")
          .select("id, working_title, writer_name, team_id, target_slot, content_type, total_episodes, received_episodes")
          .is("archived_at", null)
          .eq("meeting_type", "call_report")
          .order("working_title"),
        fetchAll<any>((f, t) => admin.from("episodes")
          .select("id, call_report_id").is("archived_at", null)
          .eq("is_current", true)
          .not("call_report_id", "is", null).order("id").range(f, t)),
        admin.from("teams")
          .select("id, name, team_head:users!teams_team_head_id_fkey(name)"),
        // Quality uses each project's ratings (Team Overview rule), listed with exactly the scores they are made of
        getProjectRatings(),
      ]);

    // Team display names
    const teamMap = new Map(
      (teams || []).map((t: any) => {
        const head = t.team_head ? (Array.isArray(t.team_head) ? t.team_head[0] : t.team_head) : null;
        return [t.id, head?.name ? `${head.name}'s Team` : t.name];
      })
    );

    // The scores each rating is made of (getProjectRatings), per CR: one-liner, and all its episodes
    type EvalDetail = { name: string; score: number; team?: string };
    const detailsOf = (itemId: string): EvalDetail[] => (counted.get(itemId) ?? []).map((c) => ({
      name: c.name,
      score: Math.round(c.score * 10) / 10,
      team: c.contentTeamAssessment ? "Content Team" : (c.teamId ? teamMap.get(c.teamId) || undefined : undefined),
    }));
    const crOneLinerEvaluators = new Map<string, EvalDetail[]>();
    for (const cr of callReports || []) crOneLinerEvaluators.set(cr.id, detailsOf(cr.id));

    // Episode count per CR, and the episodes' counted scores
    const crEpCount = new Map<string, number>();
    const crEpEvaluators = new Map<string, EvalDetail[]>();
    for (const ep of episodes) {
      crEpCount.set(ep.call_report_id, (crEpCount.get(ep.call_report_id) || 0) + 1);
      crEpEvaluators.set(ep.call_report_id, [...(crEpEvaluators.get(ep.call_report_id) ?? []), ...detailsOf(ep.id)]);
    }

    // Collect distinct slots
    const slotSet = new Set<string>();

    // Build per-project data
    const projects: any[] = [];
    for (const cr of callReports || []) {
      const olAvg = overall.get(cr.id)?.oneLiner?.score ?? null;
      const epAvg = overall.get(cr.id)?.episodes?.score ?? null;

      // Skip projects with no evaluations at all
      if (olAvg === null && epAvg === null) continue;

      // Combined quality: weighted average if both exist, else whichever exists
      let quality: number;
      if (olAvg !== null && epAvg !== null) {
        // Weight episode avg more since it's based on actual scripts
        quality = Math.round((olAvg * 0.3 + epAvg * 0.7) * 10) / 10;
      } else {
        quality = (olAvg ?? epAvg)!;
      }

      // Quantity: episode count from episodes table, fallback to received_episodes
      const quantity = crEpCount.get(cr.id) || cr.received_episodes || 0;

      if (cr.target_slot) slotSet.add(cr.target_slot);

      // Deduplicate evaluators by name (aggregate scores per person)
      const dedup = (evals: EvalDetail[]) => {
        const byName = new Map<string, { scores: number[]; team?: string }>();
        for (const e of evals) {
          if (!byName.has(e.name)) byName.set(e.name, { scores: [], team: e.team });
          byName.get(e.name)!.scores.push(e.score);
        }
        return Array.from(byName.entries()).map(([name, { scores, team }]) => ({
          name,
          score: Math.round((scores.reduce((a, b) => a + b, 0) / scores.length) * 10) / 10,
          count: scores.length,
          team: team || null,
        })).sort((a, b) => b.score - a.score);
      };

      projects.push({
        id: cr.id,
        title: cr.working_title || "Untitled",
        writer: cr.writer_name || null,
        contentType: cr.content_type || null,
        teamId: cr.team_id,
        teamName: teamMap.get(cr.team_id) || "Unknown",
        slot: cr.target_slot || null,
        quality,
        onelinerAvg: olAvg,
        onelinerEvalCount: crOneLinerEvaluators.get(cr.id)?.length || 0,
        onelinerEvaluators: dedup(crOneLinerEvaluators.get(cr.id) || []),
        episodeAvg: epAvg,
        episodicEvalCount: crEpEvaluators.get(cr.id)?.length || 0,
        episodicEvaluators: dedup(crEpEvaluators.get(cr.id) || []),
        quantity,
        totalEpisodes: cr.total_episodes || null,
      });
    }

    // Compute thresholds (use 7.0 for quality as the established "good" line)
    const qualityThreshold = 7.0;
    const quantities = projects.map((p) => p.quantity).filter((q) => q > 0);
    const quantityThreshold = quantities.length > 0 ? Math.round(median(quantities)) : 5;

    // Assign quadrants
    for (const p of projects) {
      const highQ = p.quality >= qualityThreshold;
      const highQty = p.quantity >= quantityThreshold;
      if (highQ && highQty) p.quadrant = 1;      // Stars
      else if (!highQ && highQty) p.quadrant = 2; // Volume Focus
      else if (!highQ && !highQty) p.quadrant = 3; // Needs Attention
      else p.quadrant = 4;                         // Quality Gems
    }

    // Distinct teams for filter dropdown
    const teamList = [...new Set(projects.map((p) => p.teamId))].map((tid) => ({
      id: tid,
      name: teamMap.get(tid) || "Unknown",
    })).sort((a, b) => a.name.localeCompare(b.name));

    const slots = [...slotSet].sort();

    return NextResponse.json({
      success: true,
      projects,
      thresholds: { quality: qualityThreshold, quantity: quantityThreshold },
      slots,
      teams: teamList,
    });
  } catch (error: any) {
    return NextResponse.json({ error: error.message || "Internal error" }, { status: 500 });
  }
}
