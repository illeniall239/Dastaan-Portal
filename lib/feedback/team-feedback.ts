import { createAdminClient } from "@/lib/supabase/admin";
import { fetchAll, fetchIn } from "@/lib/supabase/fetch-all";

const ONELINER_CRITERIA = [
  { label: "Conflict of Content",  scoreKey: "conflict_of_content_score",   commentKey: "conflict_of_content_comment" },
  { label: "Characterization",     scoreKey: "characterization_score",       commentKey: "characterization_comment" },
  { label: "Story Progression",    scoreKey: "story_progression_score",      commentKey: "story_progression_comment" },
  { label: "What's Next Element",  scoreKey: "whats_next_element_score",     commentKey: "whats_next_element_comment" },
  { label: "Overall One-Liner",    scoreKey: "overall_oneliner_grade_score", commentKey: "overall_oneliner_grade_comment" },
] as const;

const EPISODIC_CRITERIA = [
  { label: "Conflict of Content",  scoreKey: "conflict_of_content_score",  commentKey: "conflict_of_content_comment" },
  { label: "Characterization",     scoreKey: "characterization_score",      commentKey: "characterization_comment" },
  { label: "Story Progression",    scoreKey: "story_progression_score",     commentKey: "story_progression_comment" },
  { label: "Main Event",           scoreKey: "main_event_score",            commentKey: "main_event_comment" },
  { label: "Small Event",          scoreKey: "small_event_score",           commentKey: "small_event_comment" },
  { label: "Dragness",             scoreKey: "dragness_score",              commentKey: "dragness_comment" },
  { label: "Freezes",              scoreKey: "freezes_score",               commentKey: "freezes_comment" },
  { label: "What's Next Element",  scoreKey: "whats_next_element_score",    commentKey: "whats_next_element_comment" },
  { label: "Overall Assessment",   scoreKey: "overall_assessment_score",    commentKey: "overall_assessment_comment" },
] as const;

export type FeedbackTeam = "programming" | "content_development";

/**
 * Team Feedback: every evaluation and remark on a team's one-liners and episodes, from the Programming
 * Team and Content Development (Humera's team). The content head and their content team see the same
 * page. One row per person per item, filled in when they have evaluated it.
 */
export async function getTeamFeedbackStories(teamId: string | null) {
  const admin = createAdminClient();

  // Call reports for the team
  let crQuery = admin
    .from("call_reports")
    .select("id, working_title, writer_name, content_type, genre")
    .eq("meeting_type", "call_report")
    .is("archived_at", null)
    .order("created_at", { ascending: false });
  if (teamId) crQuery = crQuery.eq("team_id", teamId);

  const { data: callReports } = await crQuery;
  const reportIds = (callReports || []).map(r => r.id);
  if (reportIds.length === 0) return [];

  // Programming Team (team_type 'programmer'), Content Development (Humera's team), and the team's head
  const { data: allTeams } = await admin
    .from("teams")
    .select("id, team_type, team_head:users!team_head_id(email)");

  const programmingTeamIds = new Set(
    (allTeams || []).filter((t: any) => t.team_type === "programmer").map((t: any) => t.id)
  );
  const contentDevTeamIds = new Set(
    (allTeams || []).filter((t: any) => t.team_head?.email === "humera.safder@geo.tv").map((t: any) => t.id)
  );

  const bothTeamIds = [...programmingTeamIds, ...contentDevTeamIds];
  const { data: teamMembers } = bothTeamIds.length > 0
    ? await admin.from("users").select("id, name, team_id").in("team_id", bothTeamIds)
    : { data: [] };

  // Classify each user
  const globalUsers: { id: string; name: string; team: FeedbackTeam }[] = [];
  const globalUserIds = new Set<string>();
  for (const u of (teamMembers || []) as any[]) {
    const team: FeedbackTeam = programmingTeamIds.has(u.team_id) ? "programming" : "content_development";
    globalUsers.push({ id: u.id, name: u.name || "Unknown", team });
    globalUserIds.add(u.id);
  }

  // Every project's id is passed below, so those reads take the ids in chunks (a long .in() overflows
  // the URL) and read every page; a failed read leaves its list empty, as before
  // One-liner evaluations (evaluator_forms)
  const forms = await fetchIn<any>(reportIds, (chunk, f, t) => admin
    .from("evaluator_forms")
    .select(`
      id, call_report_id, evaluator_id, average_score,
      conflict_of_content_score, characterization_score, story_progression_score,
      whats_next_element_score, overall_oneliner_grade_score,
      conflict_of_content_comment, characterization_comment, story_progression_comment,
      whats_next_element_comment, overall_oneliner_grade_comment,
      closing_remarks, decision, decision_notes, submitted_at,
      themes_of_drama, corresponding_dramas, theme_category, no_of_tracks,
      first_2_eps_required, target_writer, per_ep_price_range, slot, delay_reason,
      evaluator:users!evaluator_id(id, name, role)
    `)
    .in("call_report_id", chunk)
    .not("submitted_at", "is", null)
    .order("id").range(f, t)).catch(() => null);

  // Episodes for these call reports
  const episodes = await fetchIn<any>(reportIds, (chunk, f, t) => admin
    .from("episodes")
    .select("id, call_report_id, episode_number").is("archived_at", null)
    .in("call_report_id", chunk)
    .eq("is_current", true)
    .order("episode_number", { ascending: true }).order("id").range(f, t));

  const episodeIds = (episodes || []).map((e: any) => e.id);

  // A long id list overflows the request URL; above 200 read every evaluation (paged) and keep these episodes
  const episodeIdSet = new Set(episodeIds);
  const episodicEvals = episodeIds.length
    ? (await fetchAll<any>((f, t) => {
        const q = admin
          .from("episodic_evaluations")
          .select(`
            id, episode_id, evaluator_id, overall_average,
            conflict_of_content_score, characterization_score, story_progression_score,
            main_event_score, small_event_score, dragness_score,
            freezes_score, whats_next_element_score, overall_assessment_score,
            conflict_of_content_comment, characterization_comment, story_progression_comment,
            main_event_comment, small_event_comment, dragness_comment,
            freezes_comment, whats_next_element_comment, overall_assessment_comment,
            decision, decision_notes, submitted_at,
            no_of_pages, no_of_scenes, freeze_ending_scene,
            scenes_remarks, characterization_remarks,
            evaluator:users!evaluator_id(id, name, role)
          `);
        return (episodeIds.length <= 200 ? q.in("episode_id", episodeIds) : q).order("id").range(f, t);
      })).filter((e) => episodeIdSet.has(e.episode_id))
    : [];

  const formsByReport = new Map<string, any[]>();
  for (const f of (forms as any[]) || []) {
    const ev = Array.isArray(f.evaluator) ? f.evaluator[0] : f.evaluator;
    if (!ev || !globalUserIds.has(ev.id)) continue;
    if (!formsByReport.has(f.call_report_id)) formsByReport.set(f.call_report_id, []);
    formsByReport.get(f.call_report_id)!.push({ ...f, _ev: ev });
  }

  const epEvalsByEpisode = new Map<string, any[]>();
  for (const e of (episodicEvals as any[]) || []) {
    const ev = Array.isArray(e.evaluator) ? e.evaluator[0] : e.evaluator;
    if (!ev || !globalUserIds.has(ev.id)) continue;
    if (!epEvalsByEpisode.has(e.episode_id)) epEvalsByEpisode.set(e.episode_id, []);
    epEvalsByEpisode.get(e.episode_id)!.push({ ...e, _ev: ev });
  }

  const episodesByReport = new Map<string, any[]>();
  for (const ep of (episodes as any[]) || []) {
    if (!episodesByReport.has(ep.call_report_id)) episodesByReport.set(ep.call_report_id, []);
    episodesByReport.get(ep.call_report_id)!.push(ep);
  }

  // Programmer feedback notes (with attachments)
  const programmerFeedbackRows = (await fetchIn<any>(reportIds, (chunk, f, t) => admin
    .from("programmer_feedback")
    .select(`
      id, call_report_id, feedback_date, content, created_at,
      programmer:users!programmer_id(name)
    `)
    .in("call_report_id", chunk)
    .order("feedback_date", { ascending: false })
    .order("id").range(f, t)).catch(() => [])).sort((a, b) => String(b.feedback_date ?? "").localeCompare(String(a.feedback_date ?? "")));

  const pfIds = (programmerFeedbackRows || []).map((r: any) => r.id);
  const pfAttachmentsByEntry: Record<string, any[]> = {};
  if (pfIds.length > 0) {
    const pfAtts = await fetchIn<any>(pfIds, (chunk, f, t) => admin
      .from("attachments")
      .select("id, entity_id, file_name, file_path, file_type")
      .eq("entity_type", "programmer_feedback")
      .in("entity_id", chunk)
      .order("id").range(f, t)).catch(() => null);
    for (const att of pfAtts || []) {
      if (!pfAttachmentsByEntry[att.entity_id]) pfAttachmentsByEntry[att.entity_id] = [];
      pfAttachmentsByEntry[att.entity_id].push(att);
    }
  }

  const programmerFeedbackByReport = new Map<string, any[]>();
  for (const row of (programmerFeedbackRows || []) as any[]) {
    if (!programmerFeedbackByReport.has(row.call_report_id)) programmerFeedbackByReport.set(row.call_report_id, []);
    programmerFeedbackByReport.get(row.call_report_id)!.push({ ...row, attachments: pfAttachmentsByEntry[row.id] || [] });
  }

  const byTeamThenName = (a: { team: FeedbackTeam; evaluatorName: string }, b: { team: FeedbackTeam; evaluatorName: string }) =>
    a.team.localeCompare(b.team) || a.evaluatorName.localeCompare(b.evaluatorName);

  return (callReports || []).map(cr => {
    const submittedMap = new Map<string, any>();
    for (const f of formsByReport.get(cr.id) || []) submittedMap.set(f._ev.id, f);

    const evaluations = globalUsers.map(u => {
      const f = submittedMap.get(u.id);
      return {
        id: f?.id || `${cr.id}__${u.id}`,
        evaluatorName: u.name,
        team: u.team,
        averageScore: f?.average_score ?? null,
        criteria: ONELINER_CRITERIA.map(c => ({ label: c.label, score: f?.[c.scoreKey] ?? null, comment: f?.[c.commentKey] ?? null })),
        closingRemarks:      f?.closing_remarks       ?? null,
        decision:            f?.decision              ?? null,
        decisionNotes:       f?.decision_notes        ?? null,
        submittedAt:         f?.submitted_at          ?? null,
        themesOfDrama:       f?.themes_of_drama       ?? null,
        correspondingDramas: f?.corresponding_dramas  ?? null,
        categoryOfTheme:     f?.theme_category        ?? null,
        noOfTracks:          f?.no_of_tracks          ?? null,
        first2EpsRequired:   f?.first_2_eps_required  ?? null,
        targetWriter:        f?.target_writer         ?? null,
        perEpPriceRange:     f?.per_ep_price_range    ?? null,
        slot:                f?.slot                  ?? null,
        delayReason:         f?.delay_reason          ?? null,
      };
    }).sort(byTeamThenName);

    const epList = (episodesByReport.get(cr.id) || []).map((ep: any) => {
      const epSubmittedMap = new Map<string, any>();
      for (const e of epEvalsByEpisode.get(ep.id) || []) epSubmittedMap.set(e._ev.id, e);

      const epEvals = globalUsers.map(u => {
        const e = epSubmittedMap.get(u.id);
        return {
          id: e?.id || `${ep.id}__${u.id}`,
          evaluatorName: u.name,
          team: u.team,
          overallAverage: e?.overall_average ?? null,
          criteria: EPISODIC_CRITERIA.map(c => ({ label: c.label, score: e?.[c.scoreKey] ?? null, comment: e?.[c.commentKey] ?? null })),
          decision:                e?.decision                 ?? null,
          decisionNotes:           e?.decision_notes           ?? null,
          submittedAt:             e?.submitted_at             ?? null,
          noOfPages:               e?.no_of_pages              ?? null,
          noOfScenes:              e?.no_of_scenes             ?? null,
          freezeEndingScene:       e?.freeze_ending_scene      ?? null,
          scenesRemarks:           e?.scenes_remarks           ?? null,
          characterizationRemarks: e?.characterization_remarks ?? null,
        };
      }).sort(byTeamThenName);

      return { id: ep.id, episodeNumber: ep.episode_number, evaluations: epEvals };
    });

    return {
      id: cr.id,
      workingTitle: cr.working_title || "Untitled",
      writerName:   cr.writer_name || null,
      contentType:  cr.content_type || null,
      genre:        cr.genre || null,
      evaluations,
      episodes: epList,
      programmerFeedback: programmerFeedbackByReport.get(cr.id) || [],
    };
  });
}
