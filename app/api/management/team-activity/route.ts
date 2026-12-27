import { NextRequest, NextResponse } from "next/server";
import { createAdminClient } from "@/lib/supabase/admin";
import { formatTeamDisplayName, getTeamDisplayLabel } from "@/lib/management/team-display";
import { requireApiAuth } from "@/lib/api/auth";
import { fetchAll } from "@/lib/supabase/fetch-all";
import { countEpisodes } from "@/lib/evaluations/team-versions";

export const dynamic = "force-dynamic";

export async function GET(request: NextRequest) {
  const auth = await requireApiAuth(["management", "management_viewer"]);
  if (!auth.success) return auth.response;

  try {
    const admin = createAdminClient();
    const { searchParams } = new URL(request.url);
    const fromParam = searchParams.get("from");
    const fromDate = fromParam ? new Date(fromParam).toISOString() : null;

    // ── Fetch all data in parallel ─────────────────────────────────────────────
    const [
      { data: teams },
      { data: users },
      { data: callReports },
      { data: evalForms },
      { data: oneLiners },
      { data: sessions },
      { data: episodes },
      { data: episodicEvals },
    ] = await Promise.all([
      admin.from("teams").select("id, name, team_type, team_head_id").order("name"),
      admin.from("users").select("id, name, role, email, team_id, status").eq("status", "active"),
      admin
        .from("call_reports")
        .select("id, created_by, created_at, original_submission_date")
        .eq("meeting_type", "call_report")
        .is("archived_at", null),
      fetchAll((f, t) => admin
        .from("evaluator_forms")
        .select("id, evaluator_id, call_report_id, submitted_at, original_submission_date")
        .not("submitted_at", "is", null)
        .order("id").range(f, t)).then((data) => ({ data }), () => ({ data: null })),
      admin
        .from("detailed_one_liners")
        .select("id, created_by, created_at"),
      fetchAll((f, t) => admin
        .from("user_sessions")
        .select("user_id, login_at, last_seen_at, logout_at, active_minutes")
        .order("login_at", { ascending: false }).order("id").range(f, t)).then((data) => ({ data })),
      fetchAll((f, t) => admin
        .from("episodes")
        .select("id, logged_by, created_at, original_submission_date").is("archived_at", null).order("id").range(f, t)).then((data) => ({ data })),
      fetchAll((f, t) => admin
        .from("episodic_evaluations")
        .select("id, evaluator_id, episode_id, revision_id, submitted_at, original_submission_date").order("id").range(f, t)).then((data) => ({ data })),
    ]);

    const NOW = new Date();
    const TEN_MINUTES_MS = 10 * 60 * 1000;

    const effectiveDate = (record: { original_submission_date?: string | null; created_at: string }) =>
      record.original_submission_date ?? record.created_at;

    const inPeriod = (dateStr: string | null) => {
      if (!dateStr) return false;
      if (!fromDate) return true;
      return new Date(dateStr) >= new Date(fromDate);
    };

    // ── Build login data per user (all-time) ───────────────────────────────────
    const sessionsByUser: Record<string, { login_at: string; last_seen_at: string; logout_at: string | null }[]> = {};
    for (const s of sessions || []) {
      if (!sessionsByUser[s.user_id]) sessionsByUser[s.user_id] = [];
      sessionsByUser[s.user_id].push(s);
    }

    const FALLBACK_CAP_MINUTES = 120; // 2h cap for sessions without active_minutes tracking

    const medianOf = (values: number[]): number => {
      if (values.length === 0) return 0;
      const sorted = [...values].sort((a, b) => a - b);
      const mid = Math.floor(sorted.length / 2);
      return sorted.length % 2 === 0
        ? Math.round((sorted[mid - 1] + sorted[mid]) / 2)
        : sorted[mid];
    };

    const loginDataByUser: Record<string, {
      total_sessions: number;
      effective_last_login: string | null;
      is_online: boolean;
      period_minutes: number;
    }> = {};
    for (const u of users || []) {
      const userSessions = sessionsByUser[u.id] || [];
      const mostRecent = userSessions[0] || null;
      const lastSeenAt = mostRecent?.last_seen_at ? new Date(mostRecent.last_seen_at) : null;

      // Duration window matches the selected period filter (fromDate), not a hardcoded 7-day window
      const durationWindowStart = fromDate ? new Date(fromDate).getTime() : 0;

      const sessionDurations: number[] = [];
      for (const s of userSessions) {
        if (new Date(s.login_at).getTime() < durationWindowStart) continue;
        const activeMinutes = (s as any).active_minutes ?? 0;
        if (activeMinutes > 0) {
          sessionDurations.push(activeMinutes);
        } else {
          // Fallback: capped elapsed time for sessions without visibility tracking
          const end = s.logout_at ? new Date(s.logout_at).getTime() : NOW.getTime();
          const elapsed = Math.max(0, Math.round((end - new Date(s.login_at).getTime()) / 60000));
          sessionDurations.push(Math.min(elapsed, FALLBACK_CAP_MINUTES));
        }
      }
      const avgSessionMinutes = medianOf(sessionDurations);
      loginDataByUser[u.id] = {
        total_sessions: userSessions.length,
        effective_last_login: mostRecent?.login_at ?? null,
        is_online: lastSeenAt ? (NOW.getTime() - lastSeenAt.getTime()) < TEN_MINUTES_MS : false,
        period_minutes: avgSessionMinutes,
      };
    }

    // ── Build activity counts per user (period-filtered) ──────────────────────
    const crByUser: Record<string, number> = {};
    const pendingEvalsByUser: Record<string, number> = {};
    const evalByUser: Record<string, number> = {};
    const olByUser: Record<string, number> = {};
    const epsLoggedByUser: Record<string, number> = {};
    const epsEvalByUser: Record<string, number> = {};
    const epsEvalRowsByUser: Record<string, any[]> = {};
    const pendingEpsEvalsByUser: Record<string, number> = {};
    const lastActivityByUser: Record<string, string> = {};

    const updateLast = (userId: string, ts: string) => {
      if (!lastActivityByUser[userId] || ts > lastActivityByUser[userId]) {
        lastActivityByUser[userId] = ts;
      }
    };

    // Set of call_report_ids that have at least one submitted evaluator_form
    const evaluatedCallReportIds = new Set(
      (evalForms || []).map((ef: any) => ef.call_report_id).filter(Boolean)
    );

    for (const cr of callReports || []) {
      if (!cr.created_by || !inPeriod(effectiveDate(cr))) continue;
      crByUser[cr.created_by] = (crByUser[cr.created_by] || 0) + 1;
      updateLast(cr.created_by, effectiveDate(cr));
      if (!evaluatedCallReportIds.has(cr.id)) {
        pendingEvalsByUser[cr.created_by] = (pendingEvalsByUser[cr.created_by] || 0) + 1;
      }
    }
    for (const ef of evalForms || []) {
      const efDate = (ef as any).original_submission_date ?? ef.submitted_at;
      if (!ef.evaluator_id || !inPeriod(efDate)) continue;
      evalByUser[ef.evaluator_id] = (evalByUser[ef.evaluator_id] || 0) + 1;
      updateLast(ef.evaluator_id, efDate!);
    }
    for (const ol of oneLiners || []) {
      if (!ol.created_by || !inPeriod(ol.created_at)) continue;
      olByUser[ol.created_by] = (olByUser[ol.created_by] || 0) + 1;
      updateLast(ol.created_by, ol.created_at);
    }
    for (const ep of episodes || []) {
      if (!ep.logged_by || !inPeriod(effectiveDate(ep))) continue;
      epsLoggedByUser[ep.logged_by] = (epsLoggedByUser[ep.logged_by] || 0) + 1;
      updateLast(ep.logged_by, effectiveDate(ep));
    }
    for (const ee of episodicEvals || []) {
      const eeDate = (ee as any).original_submission_date ?? ee.submitted_at;
      if (!ee.evaluator_id || !inPeriod(eeDate)) continue;
      epsEvalByUser[ee.evaluator_id] = (epsEvalByUser[ee.evaluator_id] || 0) + 1;
      (epsEvalRowsByUser[ee.evaluator_id] ||= []).push(ee);
      updateLast(ee.evaluator_id, eeDate!);
    }

    // Build pending eps evals per user: episodes logged in period with no evaluation yet
    const evaluatedEpisodeIdSet = new Set((episodicEvals || []).map(ee => ee.episode_id));
    for (const ep of episodes || []) {
      if (!ep.logged_by || !inPeriod(effectiveDate(ep))) continue;
      if (!evaluatedEpisodeIdSet.has(ep.id)) {
        pendingEpsEvalsByUser[ep.logged_by] = (pendingEpsEvalsByUser[ep.logged_by] || 0) + 1;
      }
    }

    // ── Group users by team ────────────────────────────────────────────────────
    const usersByTeam: Record<string, typeof users> = {};
    for (const u of users || []) {
      const tid = u.team_id || "__no_team__";
      if (!usersByTeam[tid]) usersByTeam[tid] = [];
      usersByTeam[tid].push(u);
    }

    // ── Filter out management-type teams except humera's ──────────────────────
    // Build team_head_id → user lookup for display names
    const userById: Record<string, any> = {};
    for (const u of users || []) userById[u.id] = u;

    const filteredTeams = (teams || []).filter((t: any) => {
      if (t.team_type !== "management") return true;
      const headEmail = userById[t.team_head_id]?.email;
      return headEmail === "humera.safder@geo.tv";
    });

    // ── Ensure each team head appears in their team's member list ─────────────
    for (const team of filteredTeams) {
      if (!team.team_head_id) continue;
      const headUser = (users || []).find((u: any) => u.id === team.team_head_id);
      if (!headUser) continue;
      if (!usersByTeam[team.id]) usersByTeam[team.id] = [] as any;
      if (!(usersByTeam[team.id] as any[]).find((u: any) => u.id === headUser.id)) {
        (usersByTeam[team.id] as any[]).push(headUser);
      }
    }

    // ── Build memberActivity ───────────────────────────────────────────────────
    const memberActivity = filteredTeams.map(team => {
      const members = (usersByTeam[team.id] || []).map(u => {
        const lastAct = lastActivityByUser[u.id] || null;
        const login = loginDataByUser[u.id] || { total_sessions: 0, period_minutes: 0, effective_last_login: null, is_online: false };
        const isIdle = !login.effective_last_login;
        return {
          user_id: u.id,
          name: u.name,
          role: u.role,
          call_reports: crByUser[u.id] || 0,
          pending_evals: pendingEvalsByUser[u.id] || 0,
          evaluations: evalByUser[u.id] || 0,
          one_liners: olByUser[u.id] || 0,
          episodes_logged: epsLoggedByUser[u.id] || 0,
          episodes_evaluated: epsEvalByUser[u.id] || 0,
          pending_eps_evals: pendingEpsEvalsByUser[u.id] || 0,
          last_activity: lastAct,
          is_idle: isIdle,
          total_sessions: login.total_sessions,
          period_minutes: login.period_minutes,
          effective_last_login: login.effective_last_login,
          is_online: login.is_online,
        };
      });

      const onlineCount = members.filter(m => m.is_online).length;
      const lastTeamAct = members.reduce<string | null>((best, m) => {
        if (!m.last_activity) return best;
        if (!best) return m.last_activity;
        return m.last_activity > best ? m.last_activity : best;
      }, null);

      const headUser = userById[team.team_head_id];
      const displayName = formatTeamDisplayName(team.name, headUser?.name);
      const displayLabel = getTeamDisplayLabel(headUser?.email);

      return {
        team_id: team.id,
        team_name: displayName,
        display_label: displayLabel,
        team_type: team.team_type,
        member_count: members.length,
        call_reports: members.reduce((s, m) => s + m.call_reports, 0),
        pending_evals: members.reduce((s, m) => s + m.pending_evals, 0),
        evaluations: members.reduce((s, m) => s + m.evaluations, 0),
        one_liners: members.reduce((s, m) => s + m.one_liners, 0),
        episodes_logged: members.reduce((s, m) => s + m.episodes_logged, 0),
        // Team total: one per episode version (two teammates grading the same version count once)
        episodes_evaluated: countEpisodes(members.flatMap((m) => epsEvalRowsByUser[m.user_id] || [])),
        pending_eps_evals: members.reduce((s, m) => s + m.pending_eps_evals, 0),
        online_count: onlineCount,
        last_activity: lastTeamAct,
        members,
      };
    });

    return NextResponse.json({ success: true, memberActivity });
  } catch (error) {
    console.error("Error in team-activity GET:", error);
    return NextResponse.json({ error: "Failed to fetch team activity" }, { status: 500 });
  }
}
