import { NextResponse } from "next/server";
import { createAdminClient } from "@/lib/supabase/admin";
import { fetchAll } from "@/lib/supabase/fetch-all";
import { getProjectRatings } from "@/lib/management/project-ratings-server";
import { requireApiAuth } from "@/lib/api/auth";

export const dynamic = "force-dynamic";

function computeTrend(points: number[]): "improving" | "declining" | "stable" {
  if (points.length < 2) return "stable";
  // Compare avg of first half vs last half
  const mid = Math.ceil(points.length / 2);
  const firstHalf = points.slice(0, mid);
  const lastHalf = points.slice(mid);
  if (lastHalf.length === 0) return "stable";
  const firstAvg = firstHalf.reduce((a, b) => a + b, 0) / firstHalf.length;
  const lastAvg = lastHalf.reduce((a, b) => a + b, 0) / lastHalf.length;
  const diff = lastAvg - firstAvg;
  if (diff > 0.3) return "improving";
  if (diff < -0.3) return "declining";
  return "stable";
}

export async function GET() {
  const auth = await requireApiAuth(["management", "management_viewer"]);
  if (!auth.success) return auth.response;

  try {

    const admin = createAdminClient();

    const [{ data: callReports }, episodes, { data: teams }, { overall, episodeOverall, counted }] = await Promise.all([
      admin.from("call_reports")
        .select("id, working_title, team_id")
        .is("archived_at", null)
        .eq("meeting_type", "call_report")
        .order("working_title"),
      fetchAll<any>((f, t) => admin.from("episodes")
        .select("id, call_report_id, episode_number").is("archived_at", null)
        .not("call_report_id", "is", null).order("id").range(f, t)),
      admin.from("teams")
        .select("id, name, team_type, team_head:users!teams_team_head_id_fkey(name)"),
      // Each point is the item's rating (Team Overview rule), listed with exactly the scores it is made of
      getProjectRatings(),
    ]);

    // Team display names (for project labels)
    const teamMap = new Map(
      (teams || []).map((t: any) => {
        const head = t.team_head ? (Array.isArray(t.team_head) ? t.team_head[0] : t.team_head) : null;
        return [t.id, head?.name ? `${head.name}'s Team` : t.name];
      })
    );

    const evalTeamMap = new Map(
      (teams || []).map((t: any) => {
        const head = t.team_head ? (Array.isArray(t.team_head) ? t.team_head[0] : t.team_head) : null;
        let label: string;
        if (t.team_type === "programmer") {
          label = "Programming";
        } else if (t.team_type === "evaluator") {
          label = "Content";
        } else if (head?.name) {
          label = `${head.name}'s Team`;
        } else {
          label = t.name;
        }
        return [t.id, label];
      })
    );

    // The scores an item's rating is made of, labelled with the version each one is of
    const evaluatorsOf = (itemId: string) => (counted.get(itemId) ?? []).map((c) => ({
      name: `${c.name} (${c.revision ? `Rev ${c.revision}` : "Original"})`,
      score: Math.round(c.score * 10) / 10,
      teamName: c.contentTeamAssessment ? "Content Team" : evalTeamMap.get(c.teamId) || "Other",
    }));

    // Episodes per CR
    const crEpisodes = new Map<string, { id: string; epNum: number }[]>();
    for (const ep of episodes) {
      crEpisodes.set(ep.call_report_id, [...(crEpisodes.get(ep.call_report_id) ?? []), { id: ep.id, epNum: ep.episode_number }]);
    }

    // Build results
    const projects = (callReports || [])
      .map((cr) => {
        const olAvg = overall.get(cr.id)?.oneLiner?.score ?? null;
        const olEvaluators = olAvg === null ? [] : evaluatorsOf(cr.id);

        const episodeTrend: { episode: number; avgScore: number; evalCount: number; evaluators: { name: string; score: number }[] }[] = [];
        for (const ep of [...(crEpisodes.get(cr.id) ?? [])].sort((a, b) => a.epNum - b.epNum)) {
          const rating = episodeOverall.get(ep.id);
          if (rating == null) continue;
          const evaluators = evaluatorsOf(ep.id);
          episodeTrend.push({ episode: ep.epNum, avgScore: rating, evalCount: evaluators.length, evaluators });
        }

        // Skip projects with no ratings at all
        if (olAvg === null && episodeTrend.length === 0) return null;

        // Compute trend from all data points (one-liner + episodes)
        const allPoints: number[] = [];
        if (olAvg !== null) allPoints.push(olAvg);
        for (const ep of episodeTrend) allPoints.push(ep.avgScore);

        const latestScore = allPoints.length > 0 ? allPoints[allPoints.length - 1] : null;
        const trendDirection = computeTrend(allPoints);

        return {
          id: cr.id,
          title: cr.working_title || "Untitled",
          teamName: teamMap.get(cr.team_id) || "Unknown",
          onelinerAvg: olAvg,
          onelinerEvaluators: olEvaluators,
          onelinerEvalCount: olEvaluators.length,
          episodeTrend,
          trendDirection,
          latestScore,
          dataPoints: allPoints.length,
        };
      })
      .filter(Boolean);

    // Sort by most data points first (most interesting trends)
    projects.sort((a: any, b: any) => b.dataPoints - a.dataPoints);

    return NextResponse.json({ success: true, projects });
  } catch (error: any) {
    return NextResponse.json({ error: error.message || "Internal error" }, { status: 500 });
  }
}
