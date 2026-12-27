import { NextRequest, NextResponse } from "next/server";
import { createAdminClient } from "@/lib/supabase/admin";
import { createClient } from "@/lib/supabase/server";
import { applyRateLimit } from "@/lib/api-middleware";
import { RateLimitPresets } from "@/lib/rate-limit-redis";
import { formatTeamDisplayName } from "@/lib/management/team-display";
import { PKT_TIME_ZONE } from "@/lib/utils/format-date";
import { getProjectRatings } from "@/lib/management/project-ratings-server";
import { fetchIn } from "@/lib/supabase/fetch-all";

export const dynamic = "force-dynamic";

const ALLOWED_ROLES = ["admin", "management", "executive", "programmer", "management_viewer"];
const WRITE_ROLES = ["admin", "management", "programmer"];

const decisionLabels: Record<string, string> = {
  approve: "Approved", approved: "Approved",
  reject: "Rejected", rejected: "Rejected",
  needs_revision: "Needs Revision", needs_improvement: "Needs Improvement",
  need_info: "Need Info",
};
function fmtDecision(d: string | null): string | null {
  if (!d) return null;
  return decisionLabels[d] || d.replace(/_/g, " ").replace(/\b\w/g, c => c.toUpperCase());
}

function fmt(d: string | null): string | null {
  if (!d) return null;
  try {
    const date = new Date(d);
    return date.toLocaleDateString("en-GB", { timeZone: PKT_TIME_ZONE, day: "2-digit", month: "short", year: "2-digit" });
  } catch { return d; }
}

function daysBetween(d1: string | null, d2: string | null): number | null {
  if (!d1 || !d2) return null;
  const ms = new Date(d2).getTime() - new Date(d1).getTime();
  return Math.round(ms / 86400000);
}

const MONTH_ABBR = ["Jan","Feb","Mar","Apr","May","Jun","Jul","Aug","Sep","Oct","Nov","Dec"];
function monthKey(d: string | null): string | null {
  if (!d) return null;
  try {
    const date = new Date(d);
    return `${MONTH_ABBR[date.getMonth()]} ${String(date.getFullYear()).slice(2)}`;
  } catch { return null; }
}

export async function GET(request: NextRequest) {
  try {
    const supabase = await createClient();
    const { data: { user } } = await supabase.auth.getUser();
    if (!user) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });

    const rate = await applyRateLimit(request, RateLimitPresets.relaxed, user.id);
    if (!rate.success) return rate.response!;

    const { data: profile } = await supabase.from("users").select("role").eq("id", user.id).single();
    if (!profile || !ALLOWED_ROLES.includes(profile.role)) {
      return NextResponse.json({ error: "Forbidden" }, { status: 403 });
    }

    const admin = createAdminClient();

    // Each project's rating (Team Overview rule)
    const { overall } = await getProjectRatings();
    const rating = (crId: string) => overall.get(crId)?.oneLiner?.score ?? null;

    // 1. Fetch active call reports with team + slot info
    const { data: callReports, error: crErr } = await admin
      .from("call_reports")
      .select(`id, working_title, writer_name, tracking_notes, target_slot, average_initial_assessment, meeting_date, created_at, original_submission_date,
        team:teams!call_reports_team_id_fkey(id, name, team_head:users!teams_team_head_id_fkey(name))`)
      .eq("meeting_type", "call_report")
      .is("archived_at", null)
      .order("working_title", { ascending: true });

    if (crErr) throw new Error(`call_reports: ${crErr.message}`);
    if (!callReports?.length) return NextResponse.json({ projects: [] });

    const reportIds = callReports.map((r) => r.id);

    // 2. Single nested select — fetches ALL episodes (current + old versions) with
    //    embedded revisions, evaluations, and tracking in ONE round-trip.
    //    Filters on call_report_id, in chunks: a long id list overflows the URL
    //    (TypeError: fetch failed), and every active project's id is passed.
    const allEpisodes = await fetchIn<any>(reportIds, (chunk, f, t) => admin
      .from("episodes")
      .select(`
        id, call_report_id, episode_number, created_at, original_submission_date, is_current,
        episode_revisions(id, revision_number, created_at, original_submission_date),
        episodic_evaluations(episode_id, revision_id, submitted_at, original_submission_date, decision, evaluator_id, overall_average, overall_grade),
        episode_tracking(payment_request_date, payment_date, tracking_status)
      `).is("archived_at", null)
      .in("call_report_id", chunk)
      .order("episode_number", { ascending: true }).order("id").range(f, t));

    // 2b. Fetch call report (one-liner) evaluations for team-wise feedback
    const crEvals = await fetchIn<any>(reportIds, (chunk, f, t) => admin
      .from("evaluator_forms")
      .select("call_report_id, evaluator_id, submitted_at, original_submission_date, created_at, average_score, decision")
      .in("call_report_id", chunk)
      .not("submitted_at", "is", null)
      .order("id").range(f, t)).catch((e) => { throw new Error(`cr_evals: ${e.message}`); });

    // 3. Fetch evaluator→team mapping for team-wise feedback columns
    const [{ data: allTeams }, { data: allUsers }] = await Promise.all([
      admin.from("teams").select("id, name, team_type, team_head:users!teams_team_head_id_fkey(name)"),
      admin.from("users").select("id, team_id"),
    ]);

    // Build user→teamLabel map
    const teamLabelMap = new Map<string, string>();
    for (const t of allTeams || []) {
      const head = t.team_head ? (Array.isArray(t.team_head) ? t.team_head[0] : t.team_head) : null;
      let label: string;
      if (t.team_type === "programmer") {
        label = "Programming's Feedback";
      } else if (t.team_type === "evaluator") {
        label = "Content Head's Feedback";
      } else if (head?.name) {
        label = `${head.name}'s Team Feedback`;
      } else {
        label = t.name;
      }
      teamLabelMap.set(t.id, label);
    }
    const userTeamMap = new Map<string, string>();
    for (const u of allUsers || []) {
      if (u.team_id) userTeamMap.set(u.id, teamLabelMap.get(u.team_id) || "Other");
    }

    // Collect distinct feedback team labels from actual evaluations
    const feedbackTeamSet = new Set<string>();

    // Build one-liner (call report) team-wise feedback: crId → Map<teamLabel, {date, score}>
    type FbEntry = { date: string; score: number | null; decision: string | null };
    const crTeamFeedback = new Map<string, Map<string, FbEntry>>();
    const crLoggedDate = new Map<string, string>();
    for (const cr of callReports) {
      // Logged date: the original submission date when one was given (backdated entry)
      crLoggedDate.set(cr.id, (cr as any).original_submission_date || cr.meeting_date || cr.created_at);
    }
    for (const ev of (crEvals || [])) {
      const teamLabel = userTeamMap.get(ev.evaluator_id) || "Other";
      feedbackTeamSet.add(teamLabel);
      if (!crTeamFeedback.has(ev.call_report_id)) crTeamFeedback.set(ev.call_report_id, new Map());
      const teamMap = crTeamFeedback.get(ev.call_report_id)!;
      const existing = teamMap.get(teamLabel);
      // The evaluation's date: the original submission date when one was given (backdated entry), else when it was submitted
      const date = (ev as any).original_submission_date || ev.submitted_at || ev.created_at;
      if (date && (!existing || date > existing.date)) {
        teamMap.set(teamLabel, { date, score: (ev as any).average_score ?? null, decision: (ev as any).decision ?? null });
      }
    }

    if (!allEpisodes?.length) {
      return NextResponse.json({
        projects: callReports.map((cr) => {
          const td = Array.isArray(cr.team) ? cr.team[0] : cr.team;
          const th = td?.team_head ? (Array.isArray(td.team_head) ? td.team_head[0] : td.team_head) : null;
          const crFbMap = crTeamFeedback.get(cr.id);
          const olFb: Record<string, string | null> = {};
          const olScores: Record<string, string | null> = {};
          if (crFbMap) { for (const [team, entry] of crFbMap) { olFb[team] = fmt(entry.date); { const s = entry.score != null ? String(parseFloat(entry.score.toFixed(1))) : null; const d = fmtDecision(entry.decision); olScores[team] = s ? (d ? `${s} · ${d}` : s) : (d || null); } } }
          return {
            id: cr.id, workingTitle: cr.working_title, writerName: cr.writer_name,
            trackingNotes: cr.tracking_notes, targetSlot: cr.target_slot || null,
            teamName: formatTeamDisplayName(td?.name || "", th?.name),
            avgScore: rating(cr.id),
            oneLiner: { loggedDate: fmt((cr as any).original_submission_date || cr.meeting_date || cr.created_at), teamFeedback: olFb, teamScores: olScores },
            episodes: [], maxRevisions: 0, monthlySummary: [],
          };
        }),
      });
    }

    // Separate current episodes (for display) from old versions (for revision lookup)
    type EpRow = (typeof allEpisodes)[0];
    const currentEpisodes: EpRow[] = [];
    const currentEpLookup = new Map<string, string>(); // "cr_id:ep_num" → current episode id

    for (const ep of allEpisodes) {
      if (ep.is_current) {
        currentEpisodes.push(ep);
        currentEpLookup.set(`${ep.call_report_id}:${ep.episode_number}`, ep.id);
      }
    }

    if (!currentEpisodes.length) {
      return NextResponse.json({
        projects: callReports.map((cr) => {
          const td = Array.isArray(cr.team) ? cr.team[0] : cr.team;
          const th = td?.team_head ? (Array.isArray(td.team_head) ? td.team_head[0] : td.team_head) : null;
          const crFbMap = crTeamFeedback.get(cr.id);
          const olFb: Record<string, string | null> = {};
          const olScores: Record<string, string | null> = {};
          if (crFbMap) { for (const [team, entry] of crFbMap) { olFb[team] = fmt(entry.date); { const s = entry.score != null ? String(parseFloat(entry.score.toFixed(1))) : null; const d = fmtDecision(entry.decision); olScores[team] = s ? (d ? `${s} · ${d}` : s) : (d || null); } } }
          return {
            id: cr.id, workingTitle: cr.working_title, writerName: cr.writer_name,
            trackingNotes: cr.tracking_notes, targetSlot: cr.target_slot || null,
            teamName: formatTeamDisplayName(td?.name || "", th?.name),
            avgScore: rating(cr.id),
            oneLiner: { loggedDate: fmt((cr as any).original_submission_date || cr.meeting_date || cr.created_at), teamFeedback: olFb, teamScores: olScores },
            episodes: [], maxRevisions: 0, monthlySummary: [],
          };
        }),
      });
    }

    // Build old→current episode ID mapping
    const oldToCurrentEpId = new Map<string, string>();
    for (const ep of allEpisodes) {
      const currentId = currentEpLookup.get(`${ep.call_report_id}:${ep.episode_number}`);
      if (currentId) oldToCurrentEpId.set(ep.id, currentId);
    }

    // Collect revisions from ALL episodes, remap to current episode IDs
    type RevRow = { id: string; revision_number: number; created_at: string; original_submission_date: string | null };
    const revsByEpisode = new Map<string, RevRow[]>();
    for (const ep of allEpisodes) {
      const currentEpId = oldToCurrentEpId.get(ep.id) || ep.id;
      const epRevs = (ep.episode_revisions || []) as RevRow[];
      for (const rev of epRevs) {
        if (!revsByEpisode.has(currentEpId)) revsByEpisode.set(currentEpId, []);
        revsByEpisode.get(currentEpId)!.push(rev);
      }
    }
    // Sort revisions by revision_number within each episode
    for (const [, revs] of revsByEpisode) {
      revs.sort((a, b) => a.revision_number - b.revision_number);
    }

    // Collect evals from ALL episodes, remap to current episode IDs
    // Store per-team feedback dates: Map<episodeId|revisionId, Map<teamLabel, latestDate>>
    type EvalRow = { episode_id: string; revision_id: string | null; submitted_at: string | null; original_submission_date: string | null; decision: string | null; evaluator_id: string; overall_average: number | null; overall_grade: string | null };
    const baseEvalByEpisode = new Map<string, string>();
    const revEvalMap = new Map<string, string>();
    // Team-wise feedback maps: key → Map<teamLabel, {date, score, grade}>
    const baseEvalByTeam = new Map<string, Map<string, FbEntry & { grade: string | null }>>();
    const revEvalByTeam = new Map<string, Map<string, FbEntry & { grade: string | null }>>();

    for (const ep of allEpisodes) {
      const currentEpId = oldToCurrentEpId.get(ep.id) || ep.id;
      const epEvals = (ep.episodic_evaluations || []) as EvalRow[];
      for (const ev of epEvals) {
        if (!ev.submitted_at) continue;
        // The evaluation's date: the original submission date when one was given (backdated entry)
        const evDate = ev.original_submission_date ?? ev.submitted_at;
        const teamLabel = userTeamMap.get(ev.evaluator_id) || "Other";
        feedbackTeamSet.add(teamLabel);

        if (ev.revision_id) {
          const existing = revEvalMap.get(ev.revision_id);
          if (!existing || evDate > existing) {
            revEvalMap.set(ev.revision_id, evDate);
          }
          if (!revEvalByTeam.has(ev.revision_id)) revEvalByTeam.set(ev.revision_id, new Map());
          const teamMap = revEvalByTeam.get(ev.revision_id)!;
          const existingTeam = teamMap.get(teamLabel);
          if (!existingTeam || evDate > existingTeam.date) {
            teamMap.set(teamLabel, { date: evDate, score: ev.overall_average ?? null, grade: ev.overall_grade ?? null, decision: ev.decision ?? null });
          }
        } else {
          const existing = baseEvalByEpisode.get(currentEpId);
          if (!existing || evDate > existing) {
            baseEvalByEpisode.set(currentEpId, evDate);
          }
          if (!baseEvalByTeam.has(currentEpId)) baseEvalByTeam.set(currentEpId, new Map());
          const teamMap = baseEvalByTeam.get(currentEpId)!;
          const existingTeam = teamMap.get(teamLabel);
          if (!existingTeam || evDate > existingTeam.date) {
            teamMap.set(teamLabel, { date: evDate, score: ev.overall_average ?? null, grade: ev.overall_grade ?? null, decision: ev.decision ?? null });
          }
        }
      }
    }

    // Extract tracking from current episodes only
    type TrackRow = { payment_request_date: string | null; payment_date: string | null; tracking_status: string | null };
    const trackingByEpisode = new Map<string, TrackRow>();
    for (const ep of currentEpisodes) {
      const trArr = (ep.episode_tracking || []) as TrackRow[];
      if (trArr.length > 0) trackingByEpisode.set(ep.id, trArr[0]);
    }

    // Group current episodes by call_report_id
    const epsByReport = new Map<string, EpRow[]>();
    for (const ep of currentEpisodes) {
      if (!epsByReport.has(ep.call_report_id)) epsByReport.set(ep.call_report_id, []);
      epsByReport.get(ep.call_report_id)!.push(ep);
    }

    // Build response
    const now = new Date().toISOString();
    const projects = callReports.map((cr) => {
      const crEps = epsByReport.get(cr.id) || [];
      let maxRevisions = 0;

      // Monthly summary buckets for this project
      const monthBuckets = new Map<string, { freshEps: number; revEps: number }>();

      const mappedEpisodes = crEps.map((ep) => {
        const epRevs = revsByEpisode.get(ep.id) || [];
        if (epRevs.length > maxRevisions) maxRevisions = epRevs.length;

        const tr = trackingByEpisode.get(ep.id);

        // Raw dates for feedback days calculation
        const rawFirstCopy = ep.original_submission_date ?? ep.created_at;
        const rawFirstFeedback = baseEvalByEpisode.get(ep.id) ?? null;

        // Bucket fresh episode into month
        const mk = monthKey(rawFirstCopy);
        if (mk) {
          if (!monthBuckets.has(mk)) monthBuckets.set(mk, { freshEps: 0, revEps: 0 });
          monthBuckets.get(mk)!.freshEps++;
        }

        // Build team-wise feedback + per-team days + scores for first copy
        const baseTeamFeedback: Record<string, string | null> = {};
        const baseTeamDays: Record<string, number | null> = {};
        const baseTeamScores: Record<string, string | null> = {};
        const baseTeamMap = baseEvalByTeam.get(ep.id);
        for (const team of feedbackTeamSet) {
          const entry = baseTeamMap?.get(team) ?? null;
          baseTeamFeedback[team] = entry ? fmt(entry.date) : null;
          baseTeamDays[team] = entry
            ? daysBetween(rawFirstCopy, entry.date)
            : daysBetween(rawFirstCopy, now);
          const s = entry?.score != null ? String(parseFloat(entry.score.toFixed(1))) : null;
          const d = fmtDecision(entry?.decision ?? null);
          baseTeamScores[team] = s ? (d ? `${s} · ${d}` : s) : (d || null);
        }

        return {
          id: ep.id,
          episodeNumber: ep.episode_number,
          firstCopyDate: fmt(rawFirstCopy),
          firstCopyFeedbackDate: fmt(rawFirstFeedback),
          firstCopyFeedbackDays: daysBetween(rawFirstCopy, rawFirstFeedback),
          firstCopyTeamFeedback: baseTeamFeedback,
          firstCopyTeamDays: baseTeamDays,
          firstCopyTeamScores: baseTeamScores,
          revisions: epRevs.map((rev) => {
            const rawRevDate = rev.original_submission_date ?? rev.created_at;
            const rawRevFeedback = revEvalMap.get(rev.id) ?? null;

            // Bucket revision into month
            const rmk = monthKey(rawRevDate);
            if (rmk) {
              if (!monthBuckets.has(rmk)) monthBuckets.set(rmk, { freshEps: 0, revEps: 0 });
              monthBuckets.get(rmk)!.revEps++;
            }

            // Build team-wise feedback + per-team days + scores for revision
            const revTeamFeedback: Record<string, string | null> = {};
            const revTeamDays: Record<string, number | null> = {};
            const revTeamScores: Record<string, string | null> = {};
            const revTeamMap = revEvalByTeam.get(rev.id);
            for (const team of feedbackTeamSet) {
              const entry = revTeamMap?.get(team) ?? null;
              revTeamFeedback[team] = entry ? fmt(entry.date) : null;
              revTeamDays[team] = entry
                ? daysBetween(rawRevDate, entry.date)
                : daysBetween(rawRevDate, now);
              const s = entry?.score != null ? String(parseFloat(entry.score.toFixed(1))) : null;
              const d = fmtDecision(entry?.decision ?? null);
              revTeamScores[team] = s ? (d ? `${s} · ${d}` : s) : (d || null);
            }

            return {
              revisionNumber: rev.revision_number,
              receivedDate: fmt(rawRevDate),
              feedbackDate: fmt(rawRevFeedback),
              feedbackDays: daysBetween(rawRevDate, rawRevFeedback),
              teamFeedback: revTeamFeedback,
              teamDays: revTeamDays,
              teamScores: revTeamScores,
            };
          }),
          paymentRequestDate: tr?.payment_request_date ?? null,
          paymentDate: tr?.payment_date ?? null,
          trackingStatus: tr?.tracking_status ?? null,
        };
      });

      // Sort monthly summary by date
      const monthlySummary = Array.from(monthBuckets.entries())
        .sort((a, b) => {
          const parseMonthKey = (k: string) => {
            const [mon, yr] = k.split(" ");
            const months = ["Jan","Feb","Mar","Apr","May","Jun","Jul","Aug","Sep","Oct","Nov","Dec"];
            return (2000 + parseInt(yr)) * 100 + months.indexOf(mon);
          };
          return parseMonthKey(a[0]) - parseMonthKey(b[0]);
        })
        .map(([month, counts]) => ({ month, ...counts }));

      const teamData = Array.isArray(cr.team) ? cr.team[0] : cr.team;
      const teamHead = teamData?.team_head ? (Array.isArray(teamData.team_head) ? teamData.team_head[0] : teamData.team_head) : null;

      // Build one-liner team feedback + per-team days + scores for this project
      const crFbMap = crTeamFeedback.get(cr.id);
      const rawCrLogged = crLoggedDate.get(cr.id) ?? null;
      const oneLinerTeamFeedback: Record<string, string | null> = {};
      const oneLinerTeamDays: Record<string, number | null> = {};
      const oneLinerTeamScores: Record<string, string | null> = {};
      for (const team of feedbackTeamSet) {
        const entry = crFbMap?.get(team) ?? null;
        oneLinerTeamFeedback[team] = entry ? fmt(entry.date) : null;
        oneLinerTeamDays[team] = rawCrLogged
          ? (entry ? daysBetween(rawCrLogged, entry.date) : daysBetween(rawCrLogged, now))
          : null;
        const s = entry?.score != null ? String(parseFloat(entry.score.toFixed(1))) : null;
        const d = fmtDecision(entry?.decision ?? null);
        oneLinerTeamScores[team] = s ? (d ? `${s} · ${d}` : s) : (d || null);
      }

      return {
        id: cr.id,
        workingTitle: cr.working_title || "Untitled",
        writerName: cr.writer_name || null,
        trackingNotes: cr.tracking_notes || null,
        targetSlot: cr.target_slot || null,
        teamName: formatTeamDisplayName(teamData?.name || "", teamHead?.name),
        avgScore: rating(cr.id),
        oneLiner: {
          loggedDate: fmt(rawCrLogged),
          teamFeedback: oneLinerTeamFeedback,
          teamDays: oneLinerTeamDays,
          teamScores: oneLinerTeamScores,
        },
        episodes: mappedEpisodes,
        maxRevisions,
        monthlySummary,
      };
    });

    // Compute global max revisions
    const globalMaxRevisions = Math.max(0, ...projects.map((p) => p.maxRevisions));

    // Sort feedback teams: Programming first, then alphabetically
    const feedbackTeams = Array.from(feedbackTeamSet).sort((a, b) => {
      if (a === "Programming's Feedback") return -1;
      if (b === "Programming's Feedback") return 1;
      return a.localeCompare(b);
    });

    return NextResponse.json({ projects, globalMaxRevisions, feedbackTeams });
  } catch (error) {
    console.error("Tracking API error:", error);
    return NextResponse.json({ error: "An unexpected error occurred" }, { status: 500 });
  }
}

export async function PATCH(request: NextRequest) {
  try {
    const supabase = await createClient();
    const { data: { user } } = await supabase.auth.getUser();
    if (!user) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });

    const { data: profile } = await supabase.from("users").select("role").eq("id", user.id).single();
    if (!profile || !WRITE_ROLES.includes(profile.role)) {
      return NextResponse.json({ error: "Forbidden" }, { status: 403 });
    }

    const body = await request.json();
    const admin = createAdminClient();

    // Update call_report tracking_notes (writer's commitment)
    if (body.call_report_id && body.tracking_notes !== undefined) {
      const { error } = await admin
        .from("call_reports")
        .update({ tracking_notes: body.tracking_notes })
        .eq("id", body.call_report_id);
      if (error) throw error;
      return NextResponse.json({ success: true });
    }

    // Upsert episode tracking fields
    if (body.episode_id) {
      const updates: Record<string, unknown> = { updated_at: new Date().toISOString(), updated_by: user.id };
      if (body.payment_request_date !== undefined) updates.payment_request_date = body.payment_request_date;
      if (body.payment_date !== undefined) updates.payment_date = body.payment_date;
      if (body.tracking_status !== undefined) updates.tracking_status = body.tracking_status;

      const { error } = await admin
        .from("episode_tracking")
        .upsert(
          { episode_id: body.episode_id, ...updates },
          { onConflict: "episode_id" }
        );
      if (error) throw error;
      return NextResponse.json({ success: true });
    }

    return NextResponse.json({ error: "Invalid request" }, { status: 400 });
  } catch (error) {
    console.error("Tracking PATCH error:", error);
    return NextResponse.json({ error: "Failed to save" }, { status: 500 });
  }
}
