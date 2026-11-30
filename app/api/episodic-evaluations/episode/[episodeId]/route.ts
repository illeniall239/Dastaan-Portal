export const dynamic = 'force-dynamic';

import { NextResponse } from "next/server";
import { logger } from "@/lib/logger";
import { createClient } from "@/lib/supabase/server";
import { createAdminClient } from "@/lib/supabase/admin";
import { getProgrammingTeamMemberIds } from "@/lib/management/programming-team";
import { episodeIdParamSchema } from "@/lib/validations/uuid-params";
import { applyRateLimit } from '@/lib/api-middleware';
import { RateLimitPresets } from '@/lib/rate-limit-redis';

/**
 * GET /api/episodic-evaluations/episode/[episodeId]
 * Get the current evaluator's evaluation for a specific episode
 * Used to check if evaluator has already evaluated this episode
 */
export async function GET(
  request: Request,
  { params }: { params: Promise<{ episodeId: string }> }
) {
  try {
    const { episodeId } = await params;

  // Validate UUID format
  const paramValidation = episodeIdParamSchema.safeParse({ episodeId });
  if (!paramValidation.success) {
    return NextResponse.json(
      { error: "Invalid episode ID format", details: paramValidation.error.format() },
      { status: 400 }
    );
  }

  const supabase = await createClient();

  // Check authentication
  const { data: { user } } = await supabase.auth.getUser();
  if (!user) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }

    const rate = await applyRateLimit(request, RateLimitPresets.relaxed, user.id);
    if (!rate.success) return rate.response!;

  // Check user role
  const { data: userData, error: userQueryError } = await createAdminClient()
    .from("users")
    .select("role")
    .eq("id", user.id)
    .single();

  if (userQueryError) {
    logger.error("User role query failed", { error: userQueryError, userId: user.id, context: "GET /api/episodic-evaluations/episode/[episodeId]" });
    return NextResponse.json(
      { error: "Failed to verify user permissions", details: userQueryError.message },
      { status: 500 }
    );
  }

  if (!userData || !["evaluator", "programmer", "content_manager", "content_creator", "gcm", "admin", "management", "executive"].includes(userData.role)) {
    return NextResponse.json(
      { error: "Forbidden - Insufficient permissions" },
      { status: 403 }
    );
  }

  // The content team sees exactly what their content head sees: the head's evaluation
  let viewerId = user.id;
  if (["content_creator", "content_manager"].includes(userData.role)) {
    const adminClient = createAdminClient();
    const { data: me } = await adminClient.from("users").select("team_id").eq("id", user.id).single();
    const { data: team } = me?.team_id
      ? await adminClient.from("teams").select("team_head_id").eq("id", me.team_id).single()
      : { data: null };
    if (!team?.team_head_id) return NextResponse.json({ evaluation: null });
    viewerId = team.team_head_id;
  }

  // Check if user is on a management-type team (team-isolated episode evaluations)
  let isManagementTeam = false;
  let teamMemberIds: string[] = [];
  if (["programmer", "management"].includes(userData.role)) {
    const adminClient = createAdminClient();
    const { data: userProfile } = await adminClient
      .from("users")
      .select("team_id")
      .eq("id", user.id)
      .single();
    if (userProfile?.team_id) {
      const { data: team } = await adminClient
        .from("teams")
        .select("team_type")
        .eq("id", userProfile.team_id)
        .single();
      if (team?.team_type === "management") {
        isManagementTeam = true;
        const { data: members } = await adminClient
          .from("users")
          .select("id")
          .eq("team_id", userProfile.team_id);
        teamMemberIds = (members || []).map(m => m.id);
      }
    }
  }

    // Check if episode exists
    const { data: episode, error: episodeError } = await supabase
      .from("episodes")
      .select("id")
      .eq("id", episodeId)
      .single();

    if (episodeError || !episode) {
      return NextResponse.json(
        { error: "Episode not found" },
        { status: 404 }
      );
    }

    // Get evaluation for this episode by current evaluator, scoped by revision and/or cross_team_share_id if provided
    const url = new URL(request.url);
    const revisionId = url.searchParams.get("revision_id");
    const crossTeamShareId = url.searchParams.get("cross_team_share_id");

    let evalQuery = (viewerId !== user.id ? createAdminClient() : supabase)
      .from("episodic_evaluations")
      .select(`
        *,
        evaluator:users!evaluator_id(name, email, role),
        episode:episodes(
          *,
          call_report:call_reports(working_title, writer_name),
          story:stories(title, status)
        )
      `)
      .eq("episode_id", episodeId);

    // Programmers share evaluations as a team — find any programmer's evaluation
    // Management-type team members only see their own team's evaluations
    // All other roles fetch only their own
    // Fetch content dev member IDs to exclude from programmer scope
    let contentDevUserIds: string[] = [];
    if (!isManagementTeam && userData.role === "programmer") {
      const adminClient2 = createAdminClient();
      const { data: mgmtTeams } = await adminClient2.from("teams").select("id").eq("team_type", "management");
      if (mgmtTeams && mgmtTeams.length > 0) {
        const { data: cdUsers } = await adminClient2.from("users").select("id").in("team_id", mgmtTeams.map((t: any) => t.id));
        contentDevUserIds = (cdUsers || []).map((u: any) => u.id);
      }
    }

    if (isManagementTeam) {
      evalQuery = evalQuery.in("evaluator_id", teamMemberIds);
    } else if (userData.role === "programmer") {
      // Exclude content dev members from programmer scope
      if (contentDevUserIds.length > 0) {
        evalQuery = evalQuery.not("evaluator_id", "in", `(${contentDevUserIds.join(",")})`);
      }
    } else {
      evalQuery = evalQuery.eq("evaluator_id", viewerId);
    }

    if (revisionId) {
      evalQuery = evalQuery.eq("revision_id", revisionId);
    } else {
      evalQuery = evalQuery.is("revision_id", null);
    }

    if (crossTeamShareId) {
      evalQuery = evalQuery.eq("cross_team_share_id", crossTeamShareId);
    } else {
      evalQuery = evalQuery.is("cross_team_share_id", null);
    }

    // For programmers, pick the programming team's evaluation (anyone on the team, head included)
    const { data: found, error } = await evalQuery.limit(10);
    // One evaluation per team per version: when a member and the team head both evaluated it, the head's
    const { data: headTeams } = await createAdminClient().from("teams").select("team_head_id");
    const heads = new Set((headTeams || []).map((t: any) => t.team_head_id));
    const evaluations = [...(found || [])].sort((a: any, b: any) => Number(heads.has(b.evaluator_id)) - Number(heads.has(a.evaluator_id)));
    const programmingIds = userData.role === "programmer" && !isManagementTeam
      ? await getProgrammingTeamMemberIds(createAdminClient())
      : new Set<string>();
    const evaluation = userData.role === "programmer" && !isManagementTeam
      ? (evaluations || []).find((e: any) =>
          programmingIds.has(e.evaluator_id)
          || (e.evaluator?.role === "programmer" && !contentDevUserIds.includes(e.evaluator_id))
        ) ?? null
      : (evaluations || [])[0] ?? null;

    if (error) {
      logger.error(`Error fetching episodic evaluation: ${error instanceof Error ? error.message : String(error)}`);
      return NextResponse.json(
        { error: "Failed to fetch episodic evaluation", details: (error as any).message },
        { status: 500 }
      );
    }

    // Return evaluation if found, or null if not found
    return NextResponse.json({
      evaluation: evaluation || null,
      hasEvaluated: !!evaluation,
    });

  } catch (error) {
    logger.error(`Unexpected error: ${error instanceof Error ? error.message : String(error)}`);
    return NextResponse.json(
      { error: "An unexpected error occurred" },
      { status: 500 }
    );
  }
}
