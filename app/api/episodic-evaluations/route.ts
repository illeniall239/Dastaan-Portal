export const dynamic = 'force-dynamic';

import { NextRequest, NextResponse } from "next/server";
import { logger } from "@/lib/logger";
import { createClient } from "@/lib/supabase/server";
import { createAdminClient } from "@/lib/supabase/admin";
import { getProgrammingTeamMemberIds } from "@/lib/management/programming-team";
import { episodicEvaluationSchema } from "@/lib/validations/episodic-evaluations";
import { fetchAll } from "@/lib/supabase/fetch-all";
import { revalidatePath } from 'next/cache';
import { applyRateLimit } from '@/lib/api-middleware';
import { RateLimitPresets } from '@/lib/rate-limit-redis';
import { logAuditAction, getRequestContext } from "@/lib/audit/server";
import { episodicEvaluationRow, notifyEpisodicEvaluation } from "@/lib/evaluations/evaluate-on-log";

/**
 * POST /api/episodic-evaluations
 * Create a new episodic evaluation
 */
export async function POST(request: Request) {
  try {
    const supabase = await createClient();

  // Check authentication
  const { data: { user } } = await supabase.auth.getUser();
  if (!user) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }

    const rate = await applyRateLimit(request, RateLimitPresets.standard, user.id);
    if (!rate.success) return rate.response!;

  // Check user role and evaluation access (use admin client to bypass RLS
  // on users table — the user is already authenticated above)
  const adminClient = createAdminClient();
  const { data: userData, error: userQueryError } = await adminClient
    .from("users")
    .select("role, can_evaluate")
    .eq("id", user.id)
    .single();

  if (userQueryError) {
    logger.error("User role query failed", { error: userQueryError, userId: user.id, context: "POST /api/episodic-evaluations" });
    return NextResponse.json(
      { error: "Failed to verify user permissions", details: userQueryError.message },
      { status: 500 }
    );
  }

  if (!userData || !["evaluator", "programmer", "admin", "management", "executive", "content_manager"].includes(userData.role)) {
    return NextResponse.json(
      { error: "Forbidden - Only evaluators and management can create episodic evaluations" },
      { status: 403 }
    );
  }

  if ((userData as any).can_evaluate === false) {
    return NextResponse.json({ error: "Evaluation access has been revoked" }, { status: 403 });
  }

    // Check if programmer is on a content development (management-type) team
    let isContentDevTeam = false;
    let contentDevTeamMemberIds: string[] = [];
    if (userData.role === "programmer") {
      const { data: userWithTeam } = await adminClient.from("users").select("team_id").eq("id", user.id).single();
      if (userWithTeam?.team_id) {
        const { data: team } = await adminClient.from("teams").select("team_type").eq("id", userWithTeam.team_id).single();
        if (team?.team_type === "management") {
          isContentDevTeam = true;
          const { data: teammates } = await adminClient.from("users").select("id").eq("team_id", userWithTeam.team_id);
          contentDevTeamMemberIds = (teammates || []).map((t: any) => t.id);
        }
      }
    }

    const body = await request.json();

    // Validate input
    const validation = episodicEvaluationSchema.safeParse(body);

    if (!validation.success) {
      return NextResponse.json(
        { error: "Validation failed", details: validation.error.format() },
        { status: 400 }
      );
    }

    const evaluationData = validation.data;

    // Check if episode exists
    const { data: episode, error: episodeError } = await supabase
      .from("episodes")
      .select("id")
      .eq("id", evaluationData.episode_id)
      .single();

    if (episodeError || !episode) {
      return NextResponse.json(
        { error: "Episode not found" },
        { status: 404 }
      );
    }

    // Check for duplicate evaluation
    // Regular programmers share one eval per episode — block if any programmer already evaluated
    // Content dev team shares one eval per episode within their team
    // All other roles block only if the current user already evaluated
    let duplicateQuery = adminClient
      .from("episodic_evaluations")
      .select("id, evaluator_id, evaluator:users!evaluator_id(role)")
      .eq("episode_id", evaluationData.episode_id);

    if (isContentDevTeam) {
      duplicateQuery = (duplicateQuery as any).in("evaluator_id", contentDevTeamMemberIds);
    } else if (userData.role !== "programmer") {
      duplicateQuery = (duplicateQuery as any).eq("evaluator_id", user.id);
    }

    if (evaluationData.revision_id) {
      duplicateQuery = duplicateQuery.eq("revision_id", evaluationData.revision_id);
    } else {
      duplicateQuery = duplicateQuery.is("revision_id", null);
    }

    if (evaluationData.cross_team_share_id) {
      duplicateQuery = duplicateQuery.eq("cross_team_share_id", evaluationData.cross_team_share_id);
    } else {
      duplicateQuery = duplicateQuery.is("cross_team_share_id", null);
    }

    const { data: existingEvals } = await duplicateQuery.limit(10);

    // Fetch content dev member IDs so we can exclude them from programmer duplicate check
    let contentDevUserIds: string[] = [];
    if (!isContentDevTeam && userData.role === "programmer") {
      const { data: mgmtTeams } = await adminClient.from("teams").select("id").eq("team_type", "management");
      if (mgmtTeams && mgmtTeams.length > 0) {
        const { data: cdUsers } = await adminClient.from("users").select("id").in("team_id", mgmtTeams.map((t: any) => t.id));
        contentDevUserIds = (cdUsers || []).map((u: any) => u.id);
      }
    }

    let existingEvaluation: any = null;
    if (isContentDevTeam) {
      existingEvaluation = (existingEvals || [])[0];
    } else if (userData.role === "programmer") {
      // Block if the programming team already evaluated (anyone on the team, head included)
      const programmingIds = await getProgrammingTeamMemberIds(adminClient);
      existingEvaluation = (existingEvals || []).find((e: any) =>
        programmingIds.has(e.evaluator_id)
        || (e.evaluator?.role === "programmer" && !contentDevUserIds.includes(e.evaluator_id))
      );
    } else {
      existingEvaluation = (existingEvals || [])[0];
    }

    if (existingEvaluation) {
      const teamLabel = isContentDevTeam ? " by the content development team" : userData.role === "programmer" ? " by the programming team" : "";
      return NextResponse.json(
        { error: "This episode has already been evaluated" + (evaluationData.revision_id ? " for this revision" : "") + teamLabel },
        { status: 409 }
      );
    }

    // Insert episodic evaluation
    // Note: pages_score, scenes_score, overall_average, and overall_grade
    // will be auto-calculated by the database trigger
    const { data: evaluation, error: insertError } = await adminClient
      .from("episodic_evaluations")
      .insert({
        episode_id: evaluationData.episode_id,
        revision_id: evaluationData.revision_id || null,
        cross_team_share_id: evaluationData.cross_team_share_id || null,
        ...episodicEvaluationRow(evaluationData, user.id),
      })
      .select(`
        *,
        evaluator:users!evaluator_id(name, email),
        episode:episodes(
          *,
          call_report:call_reports(id, working_title, writer_name, call_report_writers(writer:writers(name), display_order)),
          story:stories(title, status)
        )
      `)
      .single();

    if (insertError) {
      logger.error("Error creating episodic evaluation", { error: insertError, context: "POST /api/episodic-evaluations" });
      return NextResponse.json(
        { error: insertError.message || "Failed to create episodic evaluation" },
        { status: 500 }
      );
    }

    // Audit log
    const requestContext = getRequestContext(request);
    await logAuditAction({
      entityType: "episodic_evaluation",
      entityId: evaluation.id,
      action: "created",
      performedBy: user.id,
      details: { ...requestContext, newValues: { episode_id: evaluationData.episode_id, conflict_of_content_score: evaluationData.conflict_of_content_score, characterization_score: evaluationData.characterization_score, story_progression_score: evaluationData.story_progression_score, overall_assessment_score: evaluationData.overall_assessment_score } },
    }).catch(err => logger.error("Audit log failed", { error: err }));

    // Notify the team about the new episodic evaluation, plus the team that owns the project
    // (anonymous — no evaluator name revealed)
    await notifyEpisodicEvaluation(evaluationData.episode_id, user.id)
      .catch((notifErr) => logger.error("Failed to send episodic evaluation notifications", { error: notifErr }));

    // Revalidate evaluation list pages to show new evaluations immediately
    revalidatePath('/content-department/episodic-evaluations');
    revalidatePath('/evaluator/episodic-evaluations');

    return NextResponse.json(
      {
        message: "Episodic evaluation created successfully",
        evaluation,
      },
      { status: 201 }
    );

  } catch (error) {
    logger.error(`Unexpected error: ${error instanceof Error ? error.message : String(error)}`);
    return NextResponse.json(
      { error: "An unexpected error occurred" },
      { status: 500 }
    );
  }
}

/**
 * GET /api/episodic-evaluations
 * Every episode version the viewer's team has evaluated (the Evaluated tab on Scripts & Episodes).
 * One evaluation per version: when a team member and the team head both evaluated it, the head's.
 *  - Content Development (a programmer on a management-type team): the team's evaluations
 *  - Programming: the programming team's, head included
 *  - content_creator / content_manager: their content head's
 *  - evaluator / gcm: their own
 *  - admin: everyone's (not collapsed per team)
 * can_edit mirrors PATCH /api/episodic-evaluations/[id]: the evaluator, an admin, or a programmer
 * (whose list is their own team's).
 */
export async function GET(request: NextRequest) {
  try {
    const supabase = await createClient();
    const { data: { user } } = await supabase.auth.getUser();
    if (!user) {
      return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
    }

    const rate = await applyRateLimit(request, RateLimitPresets.relaxed, user.id);
    if (!rate.success) return rate.response!;

    const admin = createAdminClient();
    const { data: me } = await admin.from("users").select("role, team_id").eq("id", user.id).single();
    if (!me || !["evaluator", "programmer", "content_manager", "content_creator", "gcm", "admin"].includes(me.role)) {
      return NextResponse.json({ error: "Forbidden - Insufficient permissions" }, { status: 403 });
    }
    const { data: myTeam } = me.team_id
      ? await admin.from("teams").select("team_type, team_head_id").eq("id", me.team_id).single()
      : { data: null };

    let evaluatorIds: string[] | null = null; // null = everyone (admin)
    if (me.role === "programmer" && myTeam?.team_type === "management") {
      const { data: mates } = await admin.from("users").select("id").eq("team_id", me.team_id);
      evaluatorIds = (mates || []).map((u: any) => u.id);
    } else if (me.role === "programmer") {
      evaluatorIds = [...(await getProgrammingTeamMemberIds(admin))];
    } else if (me.role === "content_creator" || me.role === "content_manager") {
      evaluatorIds = myTeam?.team_head_id ? [myTeam.team_head_id] : [];
    } else if (me.role !== "admin") {
      evaluatorIds = [user.id];
    }
    if (evaluatorIds && evaluatorIds.length === 0) return NextResponse.json({ data: [] });

    const rows = await fetchAll<any>((from, to) => {
      let q = admin
        .from("episodic_evaluations")
        .select(`
          id, episode_id, revision_id, evaluator_id, overall_average, decision,
          original_submission_date, submitted_at, created_at,
          evaluator:users!evaluator_id(name),
          revision:episode_revisions(revision_number),
          episode:episodes!inner(episode_number, call_report_id, story_id, archived_at,
            call_report:call_reports(working_title, writer_name), story:stories(title))
        `)
        .is("cross_team_share_id", null)
        .is("episode.archived_at", null);
      if (evaluatorIds) q = q.in("evaluator_id", evaluatorIds);
      return q.order("id").range(from, to);
    });

    // One per version for a team: the head's, otherwise the latest
    let picked = rows;
    if (evaluatorIds) {
      const { data: teams } = await admin.from("teams").select("team_head_id");
      const heads = new Set((teams || []).map((t: any) => t.team_head_id).filter(Boolean));
      const given = (r: any) => r.submitted_at ?? r.created_at;
      const byVersion = new Map<string, any>();
      for (const r of rows) {
        const key = `${r.episode_id}:${r.revision_id ?? ""}`;
        const cur = byVersion.get(key);
        const better = !cur
          || (heads.has(r.evaluator_id) && !heads.has(cur.evaluator_id))
          || (heads.has(r.evaluator_id) === heads.has(cur.evaluator_id) && given(r) > given(cur));
        if (better) byVersion.set(key, r);
      }
      picked = [...byVersion.values()];
    }

    const data = picked.map((r: any) => ({
      ...r,
      can_edit: r.evaluator_id === user.id || me.role === "admin" || me.role === "programmer",
    }));
    return NextResponse.json({ data });
  } catch (error) {
    logger.error(`Unexpected error in GET /api/episodic-evaluations: ${error instanceof Error ? error.message : String(error)}`);
    return NextResponse.json({ error: "An unexpected error occurred" }, { status: 500 });
  }
}
