import { NextRequest, NextResponse } from "next/server";
import { createAdminClient } from "@/lib/supabase/admin";
import { getProjectRatings } from "@/lib/management/project-ratings-server";
import { requireApiAuth } from "@/lib/api/auth";
import { PKT_TIME_ZONE } from "@/lib/utils/format-date";
import { fetchAll, fetchIn } from "@/lib/supabase/fetch-all";
import { pickPerVersion } from "@/lib/evaluations/team-versions";

export const dynamic = "force-dynamic";

const VALID_METRICS = [
  "ideas_logged",
  "oneliner_evals",
  "episodic_evals",
  "episodes_received",
  "approved",
  "rejected",
  "pending_oneliners",
  "pending_episodes",
] as const;

type MetricType = (typeof VALID_METRICS)[number];

interface Column {
  key: string;
  label: string;
}

interface DrillDownResult {
  columns: Column[];
  rows: Record<string, any>[];
}

export async function GET(request: NextRequest) {
  const auth = await requireApiAuth(["management", "management_viewer"]);
  if (!auth.success) return auth.response;

  try {

    const { searchParams } = request.nextUrl;
    const teamId = searchParams.get("teamId");
    const metric = searchParams.get("metric") as MetricType;

    if (!teamId || !metric || !VALID_METRICS.includes(metric)) {
      return NextResponse.json({ error: "Invalid parameters" }, { status: 400 });
    }

    const admin = createAdminClient();
    const result = await fetchMetricData(admin, metric, teamId);

    return NextResponse.json({ success: true, ...result });
  } catch (error) {
    console.error("team-drill-down error:", error);
    return NextResponse.json({ error: "Failed to fetch drill-down data" }, { status: 500 });
  }
}

async function fetchMetricData(
  admin: ReturnType<typeof createAdminClient>,
  metric: MetricType,
  teamId: string
): Promise<DrillDownResult> {
  switch (metric) {
    case "ideas_logged": {
      // Every row (the dialog has Load more)
      const data = await fetchAll((from, to) => admin
        .from("call_reports")
        .select("id, working_title, writer_name, created_at, evaluation_status")
        .eq("team_id", teamId)
        .eq("meeting_type", "call_report")
        .is("archived_at", null)
        .order("created_at", { ascending: false })
        .order("id")
        .range(from, to));
      const { overall } = await getProjectRatings();

      return {
        columns: [
          { key: "working_title", label: "Title" },
          { key: "writer_name", label: "Writer" },
          { key: "created_at", label: "Submitted" },
          { key: "current_average_score", label: "Rating" },
          { key: "evaluation_status", label: "Status" },
        ],
        rows: (data || []).map((r: any) => ({
          ...r,
          created_at: fmtDate(r.created_at),
          current_average_score: overall.get(r.id)?.oneLiner?.score.toFixed(1) ?? "—", // the project's rating (Team Overview rule)
          evaluation_status: fmtDecision(r.evaluation_status || "pending"),
        })),
      };
    }

    case "oneliner_evals": {
      // Use denormalized team_id on evaluator_forms — no member query needed
      // Every row (the dialog has Load more)
      const data = await fetchAll((from, to) => admin
        .from("evaluator_forms")
        .select("id, average_score, decision, closing_remarks, submitted_at, call_reports(working_title), users!evaluator_id(name)")
        .eq("team_id", teamId)
        .not("submitted_at", "is", null)
        .order("submitted_at", { ascending: false })
        .order("id")
        .range(from, to));

      return {
        columns: onelinerEvalCols,
        rows: (data || []).map((r: any) => ({
          working_title: r.call_reports?.working_title || "—",
          evaluator: r.users?.name || "—",
          average_score: r.average_score != null ? Number(r.average_score).toFixed(1) : "—",
          decision: fmtDecision(r.decision),
          remarks: r.closing_remarks || "—",
          submitted_at: fmtDate(r.submitted_at),
        })),
      };
    }

    case "episodic_evals": {
      // The team's members (as Team Performance counts them).
      // One row per episode version (the team's count): the head's evaluation, otherwise the latest.
      const { data: members } = await admin.from("users").select("id").eq("team_id", teamId);
      const memberIds = (members || []).map((m: any) => m.id);
      if (memberIds.length === 0) return emptyResult(episodicEvalCols);
      const [all, { data: heads }] = await Promise.all([
        fetchAll<any>((f, t) => admin
          .from("episodic_evaluations")
          .select("id, episode_id, revision_id, evaluator_id, overall_average, decision, remarks, submitted_at, episodes!inner(title, episode_number, archived_at, call_report:call_reports(working_title)), revision:episode_revisions(revision_number), evaluator:users!evaluator_id(name)")
          .in("evaluator_id", memberIds)
          .not("submitted_at", "is", null)
          .is("cross_team_share_id", null)
          .is("episodes.archived_at", null)
          .order("id").range(f, t)),
        admin.from("teams").select("team_head_id"),
      ]);
      const data = pickPerVersion(all, new Set<string>((heads || []).map((t: any) => t.team_head_id).filter(Boolean)))
        .sort((a: any, b: any) => (b.submitted_at || "").localeCompare(a.submitted_at || ""));

      return {
        columns: episodicEvalCols,
        rows: (data || []).map((r: any) => ({
          project: r.episodes?.call_report?.working_title || "—",
          episode: r.episodes ? `Ep ${r.episodes.episode_number}${r.revision?.revision_number ? ` (Rev ${r.revision.revision_number})` : ""}` : "—",
          evaluator: r.evaluator?.name || "—",
          overall_average: r.overall_average != null ? Number(r.overall_average).toFixed(1) : "—",
          decision: fmtDecision(r.decision),
          remarks: r.remarks || "—",
          submitted_at: fmtDate(r.submitted_at),
        })),
      };
    }

    case "episodes_received": {
      const { data: teamCrs } = await admin
        .from("call_reports")
        .select("id")
        .eq("team_id", teamId)
        .eq("meeting_type", "call_report")
        .is("archived_at", null);
      const crIds = (teamCrs || []).map((c: any) => c.id);
      if (crIds.length === 0) return emptyResult(episodeReceivedCols);

      // Every episode, so the list matches the card's count (the dialog shows them a page at a time)
      const data = await fetchAll<any>((f, t) => admin
        .from("episodes")
        .select("id, episode_number, title, created_at, approval_status, call_report:call_reports!call_report_id(working_title)").is("archived_at", null)
        .in("call_report_id", crIds)
        .order("created_at", { ascending: false })
        .order("id")
        .range(f, t));

      return {
        columns: episodeReceivedCols,
        rows: (data || []).map((r: any) => ({
          project: (r.call_report as any)?.working_title || "—",
          episode_number: r.episode_number ? `Ep ${r.episode_number}` : "—",
          title: r.title || "—",
          approval_status: fmtDecision(r.approval_status || "pending"),
          created_at: fmtDate(r.created_at),
        })),
      };
    }

    case "approved":
    case "rejected": {
      // The set the card counts (team_performance view): distinct stories whose one-liner an active
      // member of this team decided as approved / rejected. (call_reports has no "approved" status.)
      const { data: members } = await admin.from("users").select("id").eq("team_id", teamId).eq("status", "active");
      const memberIds = (members || []).map((m: any) => m.id);
      if (memberIds.length === 0) return emptyResult(approvalCols);

      const [decided, { overall }] = await Promise.all([
        fetchAll((from, to) => admin
          .from("one_liners")
          .select("story_id, decided_at, stories(title, call_reports(id, working_title, writer_name))")
          .in("decided_by", memberIds)
          .eq("decision", metric)
          .not("story_id", "is", null)
          .order("decided_at", { ascending: false })
          .order("id")
          .range(from, to)),
        getProjectRatings(),
      ]);

      const seen = new Set<string>();
      return {
        columns: approvalCols,
        rows: decided
          .filter((r: any) => !seen.has(r.story_id) && seen.add(r.story_id))
          .map((r: any) => {
            const cr = r.stories?.call_reports?.[0];
            return {
              working_title: cr?.working_title || r.stories?.title || "—",
              writer_name: cr?.writer_name || "—",
              current_average_score: (cr && overall.get(cr.id)?.oneLiner?.score.toFixed(1)) ?? "—", // the project's rating (Team Overview rule)
              created_at: fmtDate(r.decided_at),
            };
          }),
      };
    }

    case "pending_oneliners": {
      // Single query: left-join evaluator_forms scoped to this team's CRs
      // instead of fetching ALL evaluator_forms globally
      const { data } = await admin
        .from("call_reports")
        .select("id, working_title, writer_name, created_at, original_submission_date, evaluator_forms(id)")
        .eq("team_id", teamId)
        .eq("meeting_type", "call_report")
        .is("archived_at", null)
        .not("evaluator_forms.submitted_at", "is", null);

      // CRs where evaluator_forms array is empty = no submitted evals = pending
      const pending = (data || [])
        .filter((cr: any) => !cr.evaluator_forms || cr.evaluator_forms.length === 0)
        .map((cr: any) => {
          const effectiveDate = cr.original_submission_date ?? cr.created_at;
          const age = Math.floor((Date.now() - new Date(effectiveDate).getTime()) / 86400000);
          return {
            working_title: cr.working_title || "—",
            writer_name: cr.writer_name || "—",
            created_at: fmtDate(effectiveDate),
            age: `${age}d`,
          };
        })
        .sort((a: any, b: any) => parseInt(b.age) - parseInt(a.age));

      return { columns: pendingOneLinerCols, rows: pending };
    }

    case "pending_episodes": {
      const { data: teamCrs } = await admin
        .from("call_reports")
        .select("id, working_title")
        .eq("team_id", teamId)
        .eq("meeting_type", "call_report")
        .is("archived_at", null);
      const crIds = (teamCrs || []).map((c: any) => c.id);
      if (crIds.length === 0) return emptyResult(pendingEpisodeCols);

      const crTitleMap = new Map((teamCrs || []).map((c: any) => [c.id, c.working_title]));

      // Left-join episodic_evaluations scoped to these episodes via FK
      // instead of fetching ALL episodic_evaluations globally
      // Every page (a team's episodes pass 1000 in time), the project ids in chunks
      const episodes = await fetchIn<any>(crIds, (chunk, from, to) => admin
        .from("episodes")
        .select("id, episode_number, title, call_report_id, created_at, original_submission_date, episodic_evaluations(id)").is("archived_at", null)
        .in("call_report_id", chunk)
        .not("episodic_evaluations.submitted_at", "is", null)
        .order("id")
        .range(from, to));

      // Episodes where episodic_evaluations array is empty = pending
      const pending = (episodes || [])
        .filter((ep: any) => !ep.episodic_evaluations || ep.episodic_evaluations.length === 0)
        .map((ep: any) => {
          const effectiveDate = ep.original_submission_date ?? ep.created_at;
          const age = Math.floor((Date.now() - new Date(effectiveDate).getTime()) / 86400000);
          return {
            project: crTitleMap.get(ep.call_report_id) || "—",
            episode_number: ep.episode_number ? `Ep ${ep.episode_number}` : "—",
            title: ep.title || "—",
            created_at: fmtDate(effectiveDate),
            age: `${age}d`,
          };
        })
        .sort((a: any, b: any) => parseInt(b.age) - parseInt(a.age));

      return { columns: pendingEpisodeCols, rows: pending };
    }

    default:
      return { columns: [], rows: [] };
  }
}

// ── Column definitions ────────────────────────────────────────────────────────

const onelinerEvalCols: Column[] = [
  { key: "working_title", label: "Project" },
  { key: "evaluator", label: "Evaluator" },
  { key: "average_score", label: "Score" },
  { key: "decision", label: "Decision" },
  { key: "remarks", label: "Remarks" },
  { key: "submitted_at", label: "Date" },
];

const episodicEvalCols: Column[] = [
  { key: "project", label: "Project" },
  { key: "episode", label: "Episode" },
  { key: "evaluator", label: "Evaluator" },
  { key: "overall_average", label: "Score" },
  { key: "decision", label: "Decision" },
  { key: "remarks", label: "Remarks" },
  { key: "submitted_at", label: "Date" },
];

const episodeReceivedCols: Column[] = [
  { key: "project", label: "Project" },
  { key: "episode_number", label: "Episode" },
  { key: "title", label: "Title" },
  { key: "approval_status", label: "Status" },
  { key: "created_at", label: "Received" },
];

const approvalCols: Column[] = [
  { key: "working_title", label: "Title" },
  { key: "writer_name", label: "Writer" },
  { key: "current_average_score", label: "Rating" },
  { key: "created_at", label: "Date" },
];

const pendingOneLinerCols: Column[] = [
  { key: "working_title", label: "Title" },
  { key: "writer_name", label: "Writer" },
  { key: "created_at", label: "Submitted" },
  { key: "age", label: "Age" },
];

const pendingEpisodeCols: Column[] = [
  { key: "project", label: "Project" },
  { key: "episode_number", label: "Episode" },
  { key: "title", label: "Title" },
  { key: "created_at", label: "Submitted" },
  { key: "age", label: "Age" },
];

// ── Helpers ───────────────────────────────────────────────────────────────────

function fmtDecision(raw: string | null): string {
  if (!raw) return "—";
  const map: Record<string, string> = {
    approve: "Approve",
    approved: "Approved",
    reject: "Reject",
    rejected: "Rejected",
    needs_improvement: "Needs Improvement",
    needs_revision: "Needs Revision",
    strong_yes: "Strong Yes",
    strong_no: "Strong No",
    maybe: "Maybe",
    yes: "Yes",
    no: "No",
    pending: "Pending",
  };
  return map[raw] || raw.replace(/_/g, " ").replace(/\b\w/g, (c) => c.toUpperCase());
}

function fmtDate(dateStr: string | null): string {
  if (!dateStr) return "—";
  return new Date(dateStr).toLocaleDateString("en-PK", { timeZone: PKT_TIME_ZONE, day: "numeric", month: "short", year: "numeric" });
}

function emptyResult(columns: Column[]): DrillDownResult {
  return { columns, rows: [] };
}
