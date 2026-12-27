import { NextRequest, NextResponse } from "next/server";
import { getProgrammingTeamMemberIds } from "@/lib/management/programming-team";
import { getProjectRatings } from "@/lib/management/project-ratings-server";
import { createAdminClient } from "@/lib/supabase/admin";
import { createClient } from "@/lib/supabase/server";
import { logger } from "@/lib/logger";
import { applyRateLimit } from "@/lib/api-middleware";
import { RateLimitPresets } from "@/lib/rate-limit-redis";
import { PKT_TIME_ZONE } from "@/lib/utils/format-date";
import { fetchAll, fetchIn } from "@/lib/supabase/fetch-all";

export const dynamic = "force-dynamic";

function getISOWeek(date: Date): string {
  const d = new Date(Date.UTC(date.getFullYear(), date.getMonth(), date.getDate()));
  const dayNum = d.getUTCDay() || 7;
  d.setUTCDate(d.getUTCDate() + 4 - dayNum);
  const yearStart = new Date(Date.UTC(d.getUTCFullYear(), 0, 1));
  const week = Math.ceil(((d.getTime() - yearStart.getTime()) / 86400000 + 1) / 7);
  return `${d.getUTCFullYear()}-W${String(week).padStart(2, "0")}`;
}

function getWeekLabel(isoWeek: string): string {
  const [year, weekPart] = isoWeek.split("-W");
  const week = parseInt(weekPart);
  const jan4 = new Date(Date.UTC(parseInt(year), 0, 4));
  const dayOfWeek = jan4.getUTCDay() || 7;
  const monday = new Date(jan4.getTime() + (1 - dayOfWeek) * 86400000 + (week - 1) * 7 * 86400000);
  return monday.toLocaleDateString("en-GB", { timeZone: PKT_TIME_ZONE, day: "numeric", month: "short", year: "numeric" });
}

function getMondayFromISOWeek(isoWeek: string): Date {
  const [year, weekPart] = isoWeek.split("-W");
  const week = parseInt(weekPart);
  const jan4 = new Date(Date.UTC(parseInt(year), 0, 4));
  const dayOfWeek = jan4.getUTCDay() || 7;
  return new Date(jan4.getTime() + (1 - dayOfWeek) * 86400000 + (week - 1) * 7 * 86400000);
}

function getFirstActiveMonday(dateStr: string): Date {
  const d = new Date(dateStr + "T00:00:00Z");
  const day = d.getUTCDay();
  if (day === 1) return d;
  const daysToAdd = day === 0 ? 1 : (8 - day);
  return new Date(d.getTime() + daysToAdd * 86400000);
}

function getExpectedPerWeek(schedule: string): number | null {
  return schedule.endsWith("_per_week") ? parseInt(schedule) : null;
}

function getExpectedPerMonth(schedule: string): number | null {
  return schedule.endsWith("_per_month") ? parseInt(schedule) : null;
}

function daysBetween(d1: string | null, d2: string | null): number | null {
  if (!d1 || !d2) return null;
  const ms = new Date(d2).getTime() - new Date(d1).getTime();
  return Math.round(ms / 86400000);
}

function buildEvaluatorGrade(data: { epNums: number[]; scores: number[] }) {
  const sorted = [...data.epNums].sort((a, b) => a - b);
  const epRange = sorted.length === 0 ? "" : sorted.length === 1 ? `EP ${sorted[0]}` : `EP ${sorted[0]}–${sorted[sorted.length - 1]}`;
  const avgScore = data.scores.length
    ? Math.round((data.scores.reduce((a, b) => a + b, 0) / data.scores.length) * 10) / 10
    : null;
  return { epRange, avgScore };
}

export async function GET(request: NextRequest) {
  try {
    const supabase = await createClient();
    const { data: { user } } = await supabase.auth.getUser();
    if (!user) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });

    const rate = await applyRateLimit(request, RateLimitPresets.relaxed, user.id);
    if (!rate.success) return rate.response!;

    const { data: profile } = await supabase
      .from("users")
      .select("role")
      .eq("id", user.id)
      .single();

    if (!profile || !["admin", "management", "executive", "programmer", "management_viewer"].includes(profile.role)) {
      return NextResponse.json({ error: "Forbidden" }, { status: 403 });
    }

    const admin = createAdminClient();

    // Fetch content development team member IDs (teams with team_type='management').
    // A team head is always a member of the team they head (enforced in the database), so heads of other
    // teams never land here.
    const { data: allTeams } = await admin.from("teams").select("id, team_type");
    const mgmtTeamIds = (allTeams || []).filter((t: any) => t.team_type === "management").map((t: any) => t.id);
    let contentDevIds = new Set<string>();
    if (mgmtTeamIds.length > 0) {
      const { data: cdUsers } = await admin.from("users").select("id").in("team_id", mgmtTeamIds);
      contentDevIds = new Set((cdUsers || []).map((u: any) => u.id));
    }
    // Programming Team members (including its head) are grouped as Programming, like Content Development
    const programmingIds = await getProgrammingTeamMemberIds(admin);

    // 1. Fetch all active call reports
    const { data: callReports, error: crErr } = await admin
      .from("call_reports")
      .select(`
        id, working_title, writer_name, target_slot, total_episodes,
        aired_date, meeting_date, agreement_date, created_at, team_id, average_initial_assessment,
        team:teams!call_reports_team_id_fkey(
          id, name,
          head:users!teams_team_head_id_fkey(id, name, email)
        )
      `)
      .eq("meeting_type", "call_report")
      .is("archived_at", null)
      .order("created_at", { ascending: false });

    if (crErr) throw new Error(`call_reports query failed: ${crErr.message} (${crErr.code})`);

    if (!callReports || callReports.length === 0) {
      return NextResponse.json({ projects: [], weeks: [] });
    }

    const reportIds = callReports.map((r) => r.id);

    // Every active project's id is passed below, so those reads take the ids in chunks (a long .in()
    // overflows the URL) and read every page; a failed read leaves its list empty, as before
    // 1b. Fetch writer commitments for these call reports
    const commitments = await fetchIn<any>(reportIds, (chunk, f, t) => admin
      .from("writer_commitments")
      .select("call_report_id, commitment_schedule, commitment_schedule_custom, commitment_type, project_initiation_date, revised_commitment_date, delay_notes")
      .in("call_report_id", chunk)
      .order("id").range(f, t)).catch(() => []);

    const commitmentMap = Object.fromEntries(
      (commitments || []).map((c: any) => [c.call_report_id, c])
    );

    // 2. Fetch episodes for these call reports
    const episodes = await fetchIn<any>(reportIds, (chunk, f, t) => admin
      .from("episodes")
      .select("id, call_report_id, episode_number, created_at, original_submission_date").is("archived_at", null)
      .in("call_report_id", chunk)
      .eq("is_current", true)
      .order("episode_number", { ascending: true }).order("id").range(f, t));

    // 3. Fetch episodic evaluations + episode revisions
    // Read whole tables (paged) and keep these episodes: .in("episode_id", ~1000 ids) overflows the URL
    const episodeIds = new Set((episodes || []).map((e) => e.id));

    const epRevisions = (await fetchAll<any>((f, t) => admin
      .from("episode_revisions")
      .select("episode_id, revision_number, created_at, original_submission_date")
      .order("id").range(f, t))).filter((r) => episodeIds.has(r.episode_id));

    // Build episode → call_report lookup for revision grouping
    const episodeToReport = new Map<string, string>();
    for (const ep of episodes || []) {
      episodeToReport.set(ep.id, ep.call_report_id);
    }

    const epEvals = (await fetchAll<any>((f, t) => admin
      .from("episodic_evaluations")
      .select(`
        episode_id, evaluator_id, overall_average, submitted_at, original_submission_date,
        evaluator:users!evaluator_id(id, name, email, role)
      `)
      .order("id").range(f, t))).filter((e) => episodeIds.has(e.episode_id));

    // 4. Fetch negotiations
    const negotiations = await fetchIn<any>(reportIds, (chunk, f, t) => admin
      .from("negotiations")
      .select("call_report_id, agreed_price, proposed_price, payment_structure, project_start_date, estimated_episodes, expected_completion_date")
      .in("call_report_id", chunk)
      .not("call_report_id", "is", null)
      .order("id").range(f, t)).catch(() => []);

    // 4b. Fetch per-evaluator one-liner grades from evaluator_forms (submitted only)
    const oneLinerAssessments = await fetchIn<any>(reportIds, (chunk, f, t) => admin
      .from("evaluator_forms")
      .select(`
        call_report_id, evaluator_id, average_score,
        assessor:users!evaluator_id(id, name, email, role)
      `)
      .in("call_report_id", chunk)
      .not("submitted_at", "is", null)
      .order("id").range(f, t)).catch(() => []);

    // --- Build lookup maps ---
    const epsByReport = new Map<string, any[]>();
    for (const ep of episodes || []) {
      if (!epsByReport.has(ep.call_report_id)) epsByReport.set(ep.call_report_id, []);
      epsByReport.get(ep.call_report_id)!.push(ep);
    }

    const evalsByEpisode = new Map<string, any[]>();
    for (const ev of (epEvals as any[]) || []) {
      if (!evalsByEpisode.has(ev.episode_id)) evalsByEpisode.set(ev.episode_id, []);
      evalsByEpisode.get(ev.episode_id)!.push(ev);
    }

    const negByReport = new Map<string, any>();
    for (const n of negotiations || []) {
      if (n.call_report_id && !negByReport.has(n.call_report_id)) {
        negByReport.set(n.call_report_id, n);
      }
    }

    // Each project's rating follows the Team Overview rule; the content team's own scores (Content Team
    // Assessments) are shown in their content head's column, with the Content Head average
    const { overall, ratings, contentTeamAssessments } = await getProjectRatings();

    // Build one-liner lookup maps
    const oneLinerByReport = new Map<string, Map<string, number>>();
    const globalOneLinerAssessorMap = new Map<string, { name: string; email: string; role: string; group: string }>();

    for (const row of (oneLinerAssessments as any[]) || []) {
      const assessor = Array.isArray(row.assessor) ? row.assessor[0] : row.assessor;
      if (!assessor || row.average_score === null || row.average_score === undefined) continue;
      if (!oneLinerByReport.has(row.call_report_id)) oneLinerByReport.set(row.call_report_id, new Map());
      oneLinerByReport.get(row.call_report_id)!.set(row.evaluator_id, parseFloat(row.average_score));
      if (!globalOneLinerAssessorMap.has(row.evaluator_id)) {
        const group = contentDevIds.has(row.evaluator_id) ? "Content Development"
          : programmingIds.has(row.evaluator_id) || assessor.role === "programmer" ? "Programming"
          : ["admin", "management", "executive"].includes(assessor.role) ? "Management"
          : "Content";
        globalOneLinerAssessorMap.set(row.evaluator_id, { name: assessor.name, email: assessor.email, role: assessor.role, group });
      }
    }

    const allWeeks = new Set<string>();
    // Collect all unique evaluators across all projects for the global list
    const globalEvaluatorMap = new Map<string, { name: string; email: string; role: string; group: string }>();

    // --- Build per-project data ---
    const projects = (callReports || []).map((cr) => {
      const crEpisodes = epsByReport.get(cr.id) || [];
      const neg = negByReport.get(cr.id);

      const epsReceived = crEpisodes.length;
      const totalEps = cr.total_episodes || neg?.estimated_episodes || null;
      const epsReq = neg?.estimated_episodes || cr.total_episodes || null;
      const epsBehind = totalEps !== null ? Math.max(0, totalEps - epsReceived) : null;

      // Deadline & remaining eps
      const deadline = neg?.expected_completion_date || null;
      const epsRemaining = epsReq !== null ? Math.max(0, epsReq - epsReceived) : null;

      let perMonthEpsRequired: number | null = null;
      if (deadline && epsRemaining !== null && epsRemaining > 0) {
        const now = new Date();
        const deadlineDate = new Date(deadline);
        const monthsLeft = (deadlineDate.getFullYear() - now.getFullYear()) * 12 + (deadlineDate.getMonth() - now.getMonth());
        if (monthsLeft > 0) {
          perMonthEpsRequired = Math.ceil(epsRemaining / monthsLeft);
        }
      }

      const epEffectiveDates = crEpisodes.map((e) => new Date(e.original_submission_date ?? e.created_at));
      const firstEpDate = epEffectiveDates.length ? new Date(Math.min(...epEffectiveDates.map((d) => d.getTime()))) : null;
      const lastEpDate  = epEffectiveDates.length ? new Date(Math.max(...epEffectiveDates.map((d) => d.getTime()))) : null;

      // Week-wise delivery (must be built before status computation)
      const weekDelivery: Record<string, number> = {};
      for (const ep of crEpisodes) {
        const week = getISOWeek(new Date(ep.original_submission_date ?? ep.created_at));
        weekDelivery[week] = (weekDelivery[week] || 0) + 1;
        allWeeks.add(week);
      }

      // Pace-aware status: uses cumulative delta from commitment schedule
      let status: "RECEIVED" | "BEHIND" | "ON_TRACK" | null = null;
      if (totalEps !== null) {
        if (epsReceived >= totalEps) {
          status = "RECEIVED";
        } else {
          const commitment = commitmentMap[cr.id];
          if (commitment) {
            const effectiveStart = commitment.revised_commitment_date || commitment.project_initiation_date;
            const epw = getExpectedPerWeek(commitment.commitment_schedule);
            const epm = getExpectedPerMonth(commitment.commitment_schedule);

            if (epw !== null && effectiveStart) {
              const sortedDeliveryWeeks = Object.keys(weekDelivery).sort();
              const firstMonday = getFirstActiveMonday(effectiveStart);
              let runDel = 0;
              let latestDelta: number | null = null;
              for (const w of sortedDeliveryWeeks) {
                const wMon = getMondayFromISOWeek(w);
                if (wMon.toISOString().slice(0, 10) < effectiveStart) continue;
                runDel += weekDelivery[w];
                const elapsed = Math.round((wMon.getTime() - firstMonday.getTime()) / (7 * 86400000)) + 1;
                latestDelta = runDel - (epw * elapsed);
              }
              status = (latestDelta !== null && latestDelta < 0) ? "BEHIND" : "ON_TRACK";
            } else if (epm !== null && effectiveStart) {
              const startDate = new Date(effectiveStart + "T00:00:00Z");
              let runDel = 0;
              let latestDelta: number | null = null;
              const sortedWeeks = Object.keys(weekDelivery).sort();
              const monthSeen = new Map<string, number>();
              for (const w of sortedWeeks) {
                const wMon = getMondayFromISOWeek(w);
                if (wMon.toISOString().slice(0, 10) < effectiveStart) continue;
                const mKey = `${wMon.getUTCFullYear()}-${wMon.getUTCMonth()}`;
                monthSeen.set(mKey, (monthSeen.get(mKey) || 0) + (weekDelivery[w] || 0));
              }
              const sortedMonths = Array.from(monthSeen.entries()).sort((a, b) => a[0].localeCompare(b[0]));
              for (const [mKey, delivered] of sortedMonths) {
                runDel += delivered;
                const [y, m] = mKey.split("-").map(Number);
                const monthsElapsed = (y - startDate.getUTCFullYear()) * 12 + (m - startDate.getUTCMonth()) + 1;
                latestDelta = runDel - (epm * Math.max(1, monthsElapsed));
              }
              status = (latestDelta !== null && latestDelta < 0) ? "BEHIND" : "ON_TRACK";
            } else {
              status = (epsBehind && epsBehind > 0) ? "BEHIND" : "ON_TRACK";
            }
          } else {
            status = (epsBehind && epsBehind > 0) ? "BEHIND" : "ON_TRACK";
          }
        }
      }

      // Week-wise revisions
      const weekRevisions: Record<string, number> = {};
      for (const rev of (epRevisions as any[]) || []) {
        if (episodeToReport.get(rev.episode_id) !== cr.id) continue;
        const week = getISOWeek(new Date(rev.original_submission_date ?? rev.created_at));
        weekRevisions[week] = (weekRevisions[week] || 0) + 1;
      }

      // Build evaluator map
      const evaluatorMap = new Map<string, { name: string; email: string; role: string; epNums: number[]; scores: number[] }>();
      for (const ep of crEpisodes) {
        const evals = evalsByEpisode.get(ep.id) || [];
        for (const ev of evals) {
          const evaluator = Array.isArray(ev.evaluator) ? ev.evaluator[0] : ev.evaluator;
          if (!evaluator) continue;
          if (!evaluatorMap.has(evaluator.id)) {
            evaluatorMap.set(evaluator.id, { name: evaluator.name, email: evaluator.email, role: evaluator.role, epNums: [], scores: [] });
          }
          const entry = evaluatorMap.get(evaluator.id)!;
          entry.epNums.push(ep.episode_number);
          if (ev.overall_average !== null && ev.overall_average !== undefined) {
            entry.scores.push(parseFloat(ev.overall_average));
          }
        }
      }

      // Build allEvaluatorGrades (all evaluators, keyed by ID) and populate global map
      const allEvaluatorGrades: Record<string, { epRange: string; avgScore: number | null }> = {};
      for (const [id, data] of evaluatorMap.entries()) {
        allEvaluatorGrades[id] = buildEvaluatorGrade(data);
        if (!globalEvaluatorMap.has(id)) {
          const group = contentDevIds.has(id) ? "Content Development"
            : programmingIds.has(id) || data.role === "programmer" ? "Programming"
            : ["admin", "management", "executive"].includes(data.role) ? "Management"
            : "Content";
          globalEvaluatorMap.set(id, { name: data.name, email: data.email, role: data.role, group });
        }
      }

      // Generic evaluator grades — exclude content development team (shown in their own group)
      const evaluatorGrades = Array.from(evaluatorMap.entries())
        .filter(([id]) => !contentDevIds.has(id))
        .map(([id, data]) => {
          const { epRange, avgScore } = buildEvaluatorGrade(data);
          return { id, name: data.name, email: data.email, epRange, avgScore };
        })
        .sort((a, b) => a.name.localeCompare(b.name));

      // Compute max feedback days across all episodes
      let maxFeedbackDays: number | null = null;
      for (const ep of crEpisodes) {
        const evals = evalsByEpisode.get(ep.id) || [];
        const submittedDates = evals
          // the evaluation's date: its original submission date when one was given (backdated entry)
          .map((ev: any) => (ev.submitted_at ? ev.original_submission_date ?? ev.submitted_at : null))
          .filter((d: string | null): d is string => !!d);
        if (submittedDates.length > 0) {
          const earliest = submittedDates.sort()[0];
          const epDate = ep.original_submission_date ?? ep.created_at;
          const days = daysBetween(epDate, earliest);
          if (days !== null && (maxFeedbackDays === null || days > maxFeedbackDays)) {
            maxFeedbackDays = days;
          }
        }
      }

      const team = Array.isArray((cr as any).team) ? (cr as any).team[0] : (cr as any).team;
      const teamHead = team ? (Array.isArray(team.head) ? team.head[0] : team.head) : null;

      // The content team's assessments, shown in the team head's (content head's) column
      const olTeam = contentTeamAssessments.get(cr.id);
      const epMembers = new Map<string, { epNums: number[]; scores: number[] }>();
      for (const ep of crEpisodes) {
        const a = contentTeamAssessments.get(ep.id);
        if (!a) continue;
        const m = epMembers.get(a.byName) ?? { epNums: [], scores: [] };
        m.epNums.push(ep.episode_number);
        m.scores.push(a.score);
        epMembers.set(a.byName, m);
      }
      const r = ratings.get(cr.id);
      const contentTeam = teamHead?.id && (olTeam || epMembers.size) ? {
        headId: teamHead.id as string,
        oneLiner: olTeam ? { members: [{ name: olTeam.byName, score: olTeam.score }], avg: r?.contentHead ?? null } : null,
        episodes: epMembers.size ? {
          members: [...epMembers].map(([name, m]) => ({ name, ...buildEvaluatorGrade(m) })),
          avg: r?.episodes.contentHead?.average ?? null,
        } : null,
      } : null;
      // The head gets a column even before rating anything themselves
      const headEntry = { name: teamHead?.name, email: teamHead?.email, role: "evaluator", group: "Content" };
      if (contentTeam?.oneLiner && !globalOneLinerAssessorMap.has(contentTeam.headId)) globalOneLinerAssessorMap.set(contentTeam.headId, headEntry);
      if (contentTeam?.episodes && !globalEvaluatorMap.has(contentTeam.headId)) globalEvaluatorMap.set(contentTeam.headId, headEntry);

      return {
        id: cr.id,
        workingTitle: cr.working_title || "Untitled",
        writerName: cr.writer_name || null,
        slot: (cr as any).target_slot || null,
        totalEps,
        epsReq,
        epsReceived,
        epsBehind,
        epsRemaining,
        perMonthEpsRequired,
        status,
        deadline,
        onAirDate: (cr as any).aired_date || null,
        oneLinerGrades: Object.fromEntries(oneLinerByReport.get(cr.id) || []),
        contentTeam,
        // The project's rating (Team Overview rule), one-liner and episodes
        rating: overall.get(cr.id)?.oneLiner?.score ?? null,
        episodesRating: overall.get(cr.id)?.episodes?.score ?? null,
        loggedOn: cr.meeting_date || null,            // the day the one-liner was logged
        agreementDate: cr.agreement_date || null,     // filled in by hand on the sheet
        perEpAmount: neg?.agreed_price || neg?.proposed_price || null,
        paymentStructure: neg?.payment_structure || null,
        firstEpDate: firstEpDate?.toISOString() || null,
        lastEpDate: lastEpDate?.toISOString() || null,
        weekDelivery,
        weekRevisions,
        evaluatorGrades,
        allEvaluatorGrades,
        teamName: team?.name || null,
        teamHeadName: teamHead?.name || null,
        teamHeadEmail: teamHead?.email || null,
        commitment: commitmentMap[cr.id] ?? null,
        maxFeedbackDays,
      };
    });

    const weeks = Array.from(allWeeks).sort().map((isoWeek) => ({
      isoWeek,
      label: getWeekLabel(isoWeek),
    }));

    const evaluators = Array.from(globalEvaluatorMap.entries())
      .map(([id, data]) => ({ id, name: data.name, email: data.email, role: data.role, group: data.group }))
      .sort((a, b) => a.name.localeCompare(b.name));

    const oneLinerAssessors = Array.from(globalOneLinerAssessorMap.entries())
      .map(([id, data]) => ({ id, name: data.name, email: data.email, role: data.role, group: data.group }))
      .sort((a, b) => a.name.localeCompare(b.name));

    return NextResponse.json({ projects, weeks, evaluators, oneLinerAssessors, userRole: profile.role });
  } catch (error) {
    logger.error(`Content aging API error: ${error instanceof Error ? error.stack || error.message : JSON.stringify(error)}`);
    return NextResponse.json({ error: "An unexpected error occurred" }, { status: 500 });
  }
}
