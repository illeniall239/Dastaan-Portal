"use client";

import { useState, useEffect, useCallback, useMemo, useRef } from "react";
import { useRouter } from "next/navigation";
import { createClient } from "@/lib/supabase/client";
import { useRealtimeRefresh } from "@/lib/hooks/useRealtimeRefresh";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Badge } from "@/components/ui/badge";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { toast } from "sonner";
import {
  Loader2,
  MoreVertical,
  Download,
  FileText,
  Plus,
  Search,
  ChevronRight,
  ChevronDown,
  Pencil,
  Upload,
  Archive,
} from "lucide-react";
import type { EpisodeWithDetails } from "@/types";
import { canEditEpisode as canEditEpisodeUtil } from "@/lib/episodes/permissions";
import { BackButton } from "@/components/ui/back-button";
import { formatDate } from "@/lib/utils/format-date";
import { RevisionEvaluateList } from "@/components/episodes/revision-evaluate-list";
import { EpisodeRevisions } from "@/components/episodes/episode-revisions";
import { EvaluatedList } from "@/components/episodes/evaluated-list";
import { Tabs, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import Link from "next/link";


interface EvaluationStatus {
  [episodeId: string]: boolean;
}

interface ProjectGroup {
  projectId: string;
  projectName: string;
  projectType: "call_report" | "story";
  writerName?: string;
  projectStatus?: string;
  episodes: EpisodeWithDetails[];
  archivedEpisodes: EpisodeWithDetails[];
  evaluatedCount: number;
  totalCount: number;
  sourceId?: string;
}


// Group episodes by project (call_report or story)
function groupEpisodesByProject(episodeList: EpisodeWithDetails[], evaluationStatus: EvaluationStatus): ProjectGroup[] {
  const projectsMap = new Map<string, ProjectGroup>();

  episodeList.forEach((ep) => {
    let projectId: string;
    let projectName: string;
    let projectType: "call_report" | "story";
    let writerName: string | undefined;
    let projectStatus: string | undefined;
    let sourceId: string | undefined;

    if (ep.call_report_id && ep.call_report) {
      projectId = `call_report_${ep.call_report_id}`;
      projectName = ep.call_report.working_title;
      // Support multiple writers - use writer_names array if available, fallback to single writer_name
      const callReport = ep.call_report as any; // Type assertion for writer_names field
      writerName = callReport.writer_names && callReport.writer_names.length > 0
        ? callReport.writer_names.join(", ")
        : ep.call_report.writer_name;
      projectType = "call_report";
      sourceId = ep.call_report_id;
    } else if (ep.story_id && ep.story) {
      projectId = `story_${ep.story_id}`;
      projectName = ep.story.title;
      projectStatus = ep.story.status;
      projectType = "story";
      sourceId = ep.story_id;
    } else {
      projectId = `episode_${ep.id}`;
      projectName = ep.title || "Untitled Episode";
      projectType = "call_report";
      sourceId = ep.call_report_id || undefined;
    }

    if (!projectsMap.has(projectId)) {
      projectsMap.set(projectId, {
        projectId,
        projectName,
        projectType,
        writerName,
        projectStatus,
        episodes: [],
        archivedEpisodes: [],
        evaluatedCount: 0,
        totalCount: 0,
        sourceId,
      });
    }

    const group = projectsMap.get(projectId)!;
    if (ep.archived_at) {
      group.archivedEpisodes.push(ep);
    } else {
      group.episodes.push(ep);
      group.totalCount++;
    }
    if (evaluationStatus[ep.id]) group.evaluatedCount++;
  });

  projectsMap.forEach((group) => {
    group.episodes.sort(
      (a, b) => (a.episode_number ?? 0) - (b.episode_number ?? 0)
    );
    group.archivedEpisodes.sort(
      (a, b) => (a.episode_number ?? 0) - (b.episode_number ?? 0)
    );
  });

  return Array.from(projectsMap.values()).sort((a, b) => a.projectName.localeCompare(b.projectName));
}

export default function ProgrammerEpisodesPage() {
  const router = useRouter();
  // One client for the page's lifetime, so the callbacks and effects that use it stay stable
  const [supabase] = useState(() => createClient());

  // Episodes list state
  const [view, setView] = useState("scripts");
  const [episodes, setEpisodes] = useState<EpisodeWithDetails[]>([]);
  const [evaluationStatus, setEvaluationStatus] = useState<EvaluationStatus>({});
  const [loading, setLoading] = useState(true);
  const [loadingMore, setLoadingMore] = useState(false);
  const [searchTerm, setSearchTerm] = useState("");
  const [debouncedSearchTerm, setDebouncedSearchTerm] = useState("");
  const [expandedProjects, setExpandedProjects] = useState<Set<string>>(new Set());
  const [expandedEpisodes, setExpandedEpisodes] = useState<Set<string>>(new Set());

  // Project-based pagination state
  const [projectPage, setProjectPage] = useState(1);
  const [hasMoreProjects, setHasMoreProjects] = useState(false);
  const [totalProjects, setTotalProjects] = useState(0);
  const [currentUserId, setCurrentUserId] = useState<string | null>(null);
  const [currentUserRole, setCurrentUserRole] = useState<string | null>(null);
  const [isTeamHead, setIsTeamHead] = useState(false);
  const [currentTeamId, setCurrentTeamId] = useState<string | null>(null);
  const [revisionOpenEpisodeId, setRevisionOpenEpisodeId] = useState<string | null>(null);

  const realtimeVersion = useRealtimeRefresh(["episode_revisions", "episodes"]);

  // Team head filter: "all", or the head whose teams' projects are listed
  const [teamHead, setTeamHead] = useState("all");
  const [teamHeads, setTeamHeads] = useState<{ id: string; name: string }[]>([]);
  const teamHeadRef = useRef("all");

  // AbortController ref for cancelling in-flight requests
  const episodesAbortRef = useRef<AbortController | null>(null);
  const fetchEpisodesAndStatus = useCallback(async (page: number = 1, append: boolean = false, search: string = "") => {
    // Cancel any in-flight request
    episodesAbortRef.current?.abort();
    const controller = new AbortController();
    episodesAbortRef.current = controller;

    if (page === 1) {
      setLoading(true);
    } else {
      setLoadingMore(true);
    }

    try {
      // Fetch episodes with project-based pagination (20 projects at a time, all their episodes);
      // the request starts right away, while the viewer's role and team are looked up alongside it
      const searchParam = search ? `&search=${encodeURIComponent(search)}` : "";
      const headParam = teamHeadRef.current !== "all" ? `&team_head=${encodeURIComponent(teamHeadRef.current)}` : "";
      const responsePromise = fetch(
        `/api/episodes?group_by_project=true&project_limit=20&project_page=${page}&include_evaluation_status=true&include_archived=true${searchParam}${headParam}&_t=${Date.now()}`,
        { cache: 'no-store', signal: controller.signal }
      );
      responsePromise.catch(() => {}); // handled where it's awaited below

      const { data: { user } } = await supabase.auth.getUser();
      if (!user || controller.signal.aborted) return;

      setCurrentUserId(user.id);

      // Fetch user role and team
      const { data: userData } = await supabase
        .from("users")
        .select("role, team_id")
        .eq("id", user.id)
        .single();

      if (userData) {
        setCurrentUserRole(userData.role);
        if (userData.team_id) {
          setCurrentTeamId(userData.team_id);
          // Check if user is team head
          const { data: team } = await supabase
            .from("teams")
            .select("team_head_id")
            .eq("id", userData.team_id)
            .single();
          setIsTeamHead(team?.team_head_id === user.id);
        }
      }

      const response = await responsePromise;
      const data = await response.json();

      if (!response.ok) {
        throw new Error(data.error || "Failed to fetch episodes");
      }

      const fetchedEpisodes = data.data || [];

      // Update episodes state (append for "load more")
      if (append) {
        setEpisodes(prev => [...prev, ...fetchedEpisodes]);
      } else {
        setEpisodes(fetchedEpisodes);
      }

      // Build evaluation status from API response
      const status: EvaluationStatus = {};
      fetchedEpisodes.forEach((ep: any) => {
        status[ep.id] = ep.is_evaluated || false;
      });

      if (append) {
        setEvaluationStatus(prev => ({ ...prev, ...status }));
      } else {
        setEvaluationStatus(status);
      }

      // Update pagination state
      setProjectPage(page);
      setHasMoreProjects(data.pagination?.hasMoreProjects || false);
      setTotalProjects(data.pagination?.totalProjects || 0);
    } catch (error: any) {
      if (error.name === 'AbortError') return;
      console.error("Error fetching episodes:", error);
      toast.error(error.message || "Failed to load episodes");
    } finally {
      if (!controller.signal.aborted) {
        setLoading(false);
        setLoadingMore(false);
      }
    }
  }, [supabase]);

  // Load more projects
  const loadMoreProjects = useCallback(() => {
    if (!loadingMore && hasMoreProjects) {
      fetchEpisodesAndStatus(projectPage + 1, true, debouncedSearchTerm);
    }
  }, [loadingMore, hasMoreProjects, projectPage, fetchEpisodesAndStatus, debouncedSearchTerm]);

  // Initial load
  useEffect(() => {
    fetchEpisodesAndStatus();

    return () => {
      episodesAbortRef.current?.abort();
    };
  }, [fetchEpisodesAndStatus, realtimeVersion]);

  // Server-side search: debounce input, then re-fetch from API
  useEffect(() => {
    const timer = setTimeout(() => {
      setDebouncedSearchTerm(searchTerm);
    }, 400);
    return () => clearTimeout(timer);
  }, [searchTerm]);

  const prevSearchRef = useRef<string | null>(null);
  useEffect(() => {
    if (prevSearchRef.current === null) {
      prevSearchRef.current = debouncedSearchTerm;
      return;
    }
    if (prevSearchRef.current === debouncedSearchTerm) return;
    prevSearchRef.current = debouncedSearchTerm;
    fetchEpisodesAndStatus(1, false, debouncedSearchTerm);
  }, [debouncedSearchTerm, fetchEpisodesAndStatus]);

  // Team heads whose teams have projects, for the filter
  useEffect(() => {
    (async () => {
      const [{ data: teams }, { data: reports }] = await Promise.all([
        supabase.from("teams").select("id, team_head_id, head:users!team_head_id(name)").not("team_head_id", "is", null),
        supabase.from("call_reports").select("team_id").eq("meeting_type", "call_report").is("archived_at", null),
      ]);
      const withProjects = new Set((reports || []).map((r: any) => r.team_id));
      const heads = new Map<string, string>();
      for (const t of (teams || []) as any[]) {
        const head = Array.isArray(t.head) ? t.head[0] : t.head;
        if (withProjects.has(t.id) && head?.name) heads.set(t.team_head_id, head.name);
      }
      setTeamHeads([...heads].map(([id, name]) => ({ id, name })).sort((a, b) => a.name.localeCompare(b.name)));
    })();
  }, [supabase]);

  const changeTeamHead = (value: string) => {
    setTeamHead(value);
    teamHeadRef.current = value;
    fetchEpisodesAndStatus(1, false, debouncedSearchTerm);
  };


  const handleDownload = async (episode: EpisodeWithDetails) => {
    if (!episode.attachment_url) {
      toast.error("No file attached to this episode");
      return;
    }

    try {
      // Use signed URL endpoint for secure file access
      window.open(`/api/episodes/download/${episode.id}`, "_blank");
      toast.success("Opening file...");
    } catch (error) {
      console.error("Download error:", error);
      toast.error("Failed to download file");
    }
  };

  const handleArchive = async (episode: EpisodeWithDetails) => {
    try {
      const res = await fetch(`/api/episodes/${episode.id}/archive`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ archive: true }),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || "Failed to archive");
      toast.success(`EP ${episode.episode_number} archived`);
      setEpisodes(prev => prev.filter(e => e.id !== episode.id));
    } catch (err: any) {
      toast.error(err.message || "Failed to archive episode");
    }
  };

  // Episodes are already filtered server-side when search is active
  const filteredEpisodes = episodes;

  // Memoize grouping operation to avoid re-grouping on every render
  const projects = useMemo(
    () => groupEpisodesByProject(filteredEpisodes, evaluationStatus),
    [filteredEpisodes, evaluationStatus]
  );

  const toggleProject = (projectId: string) => {
    const next = new Set(expandedProjects);
    if (next.has(projectId)) next.delete(projectId); else next.add(projectId);
    setExpandedProjects(next);
  };

  const toggleEpisode = (episodeId: string) => {
    const next = new Set(expandedEpisodes);
    if (next.has(episodeId)) next.delete(episodeId); else next.add(episodeId);
    setExpandedEpisodes(next);
  };


  const canEditEpisode = (episode: EpisodeWithDetails): boolean => {
    if (!currentUserId || !currentUserRole) return false;
    return canEditEpisodeUtil(currentUserId, currentUserRole, episode, currentTeamId);
  };

  return (
    <div className="mobile-container mobile-section">
      <div className="flex flex-col gap-3 sm:gap-6 mb-4 sm:mb-8">
        <BackButton fallbackHref="/programmer" variant="outline" size="sm" className="w-fit" />
        <div className="flex items-center justify-between gap-3">
          <h1 className="text-xl sm:text-2xl font-bold tracking-tight">Scripts & Episodes</h1>
          <Button asChild className="bg-[#224794] hover:bg-[#1a3670] shrink-0" size="sm">
            <Link href="/programmer/log-episodes">
              <Plus className="h-4 w-4 sm:mr-2" />
              <span className="hidden sm:inline">Log New Script</span>
            </Link>
          </Button>
        </div>
      </div>

      <Tabs value={view} onValueChange={setView} className="mb-4">
        <TabsList>
          <TabsTrigger value="scripts">Scripts</TabsTrigger>
          <TabsTrigger value="evaluated">Evaluated</TabsTrigger>
        </TabsList>
      </Tabs>

      {view === "evaluated" ? (
        <EvaluatedList basePath="/programmer/episodes" />
      ) : (
      <div className="space-y-6">
          {/* Search + team head filter */}
          <div className="flex flex-col sm:flex-row gap-3">
            <div className="relative max-w-md flex-1">
              <Search className="absolute left-3 top-1/2 transform -translate-y-1/2 text-gray-400 h-4 w-4" />
              <Input
                placeholder="Search episodes..."
                value={searchTerm}
                onChange={(e) => setSearchTerm(e.target.value)}
                className="pl-10"
              />
            </div>
            <Select value={teamHead} onValueChange={changeTeamHead}>
              <SelectTrigger className="sm:w-56" aria-label="Team head">
                <SelectValue placeholder="All team heads" />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value="all">All team heads</SelectItem>
                {teamHeads.map((h) => (
                  <SelectItem key={h.id} value={h.id}>{h.name}</SelectItem>
                ))}
              </SelectContent>
            </Select>
          </div>

          {/* Episodes Table */}
          {loading ? (
            <div className="space-y-4">
              {[1, 2, 3, 4].map((i) => (
                <div key={i} className="h-20 bg-slate-100 rounded-lg animate-pulse" />
              ))}
            </div>
          ) : filteredEpisodes.length === 0 ? (
            <div className="text-center py-8 sm:py-12 bg-white rounded-lg border">
              <FileText className="mx-auto h-10 w-10 sm:h-12 sm:w-12 text-gray-400 mb-3 sm:mb-4" />
              <h3 className="text-base sm:text-lg font-semibold mb-2">No episodes found</h3>
              <p className="text-muted-foreground text-sm sm:text-base mb-3 sm:mb-4 px-3">
                {searchTerm || teamHead !== "all"
                  ? "No episodes match your search criteria"
                  : "Get started by logging your first episode"}
              </p>
            </div>
          ) : (
            <div className="space-y-3">
              {projects.map((project) => {
                const isExpanded = expandedProjects.has(project.projectId);

                return (
                  <div key={project.projectId} className="bg-white rounded-lg border shadow-sm overflow-hidden">
                    {/* Project Header */}
                    <div
                      className="px-4 py-3 sm:px-5 sm:py-4 flex items-center justify-between bg-slate-50 hover:bg-slate-100 cursor-pointer"
                      onClick={() => toggleProject(project.projectId)}
                    >
                      <div className="flex items-center gap-3 min-w-0">
                        {isExpanded ? (
                          <ChevronDown className="h-5 w-5 text-slate-600 flex-shrink-0" />
                        ) : (
                          <ChevronRight className="h-5 w-5 text-slate-600 flex-shrink-0" />
                        )}
                        <div className="min-w-0">
                          <div className="flex items-center gap-2 flex-wrap">
                            <span className="font-semibold text-base">{project.projectName}</span>
                            {project.writerName && (
                              <span className="text-sm text-muted-foreground font-normal">by {project.writerName}</span>
                            )}
                          </div>
                          {project.projectStatus && (
                            <Badge variant="secondary" className="text-xs mt-1">{project.projectStatus}</Badge>
                          )}
                        </div>
                      </div>
                      <div className="flex items-center gap-3 flex-shrink-0">
                        <span className="text-sm text-muted-foreground hidden sm:inline">
                          {project.evaluatedCount}/{project.totalCount} Evaluated
                        </span>
                        <span className="text-xs text-muted-foreground sm:hidden">
                          {project.evaluatedCount}/{project.totalCount}
                        </span>
                        <Button
                          size="sm"
                          variant="secondary"
                          asChild
                          disabled={
                            project.projectType !== "call_report" || !project.sourceId
                          }
                        >
                          <Link href={`/programmer/log-episodes?source=${project.sourceId}`} onClick={(e) => e.stopPropagation()}>
                            <Plus className="h-3 w-3 mr-1" />
                            <span className="hidden sm:inline">Add Episode</span>
                            <span className="sm:hidden">Add</span>
                          </Link>
                        </Button>
                      </div>
                    </div>

                    {/* Expanded Episode Cards */}
                    {isExpanded && (
                      <div className="p-3 sm:p-4 space-y-3 bg-slate-50/50">
                        {project.episodes.map((episode) => (
                          <div key={episode.id} className="bg-white rounded-lg border border-slate-200 overflow-hidden">
                            {/* Card Header: clickable to expand submissions */}
                            <div
                              className="px-4 py-3 sm:px-5 sm:py-3.5 flex items-center gap-2 flex-wrap cursor-pointer hover:bg-slate-50/50"
                              onClick={() => toggleEpisode(episode.id)}
                            >
                                {expandedEpisodes.has(episode.id) ? (
                                  <ChevronDown className="h-4 w-4 text-slate-400 shrink-0" />
                                ) : (
                                  <ChevronRight className="h-4 w-4 text-slate-400 shrink-0" />
                                )}
                                <Badge variant="outline" className="font-semibold">EP {episode.episode_number}</Badge>
                                {episode.version > 1 && (
                                  <Badge variant="secondary" className="text-[10px] px-1.5 py-0 h-5 bg-blue-50 text-blue-700">
                                    v{episode.version}
                                  </Badge>
                                )}
                                {episode.approval_status && (
                                  <Badge className={
                                    episode.approval_status === "approved" ? "bg-emerald-50 text-emerald-700 text-xs" :
                                    episode.approval_status === "needs_revision" ? "bg-amber-50 text-amber-700 text-xs" :
                                    "bg-rose-50 text-rose-700 text-xs"
                                  }>
                                    {episode.approval_status === "approved" ? "Approved" : episode.approval_status === "needs_revision" ? "Needs Revision" : "Rejected"}
                                  </Badge>
                                )}
                              <div className="ml-auto flex items-center gap-2">
                                <span className="text-xs text-muted-foreground">
                                  {episode.original_submission_date ? formatDate(episode.original_submission_date) : formatDate(episode.created_at)}
                                </span>
                                <DropdownMenu>
                                  <DropdownMenuTrigger asChild>
                                    <Button variant="ghost" size="sm" className="h-7 w-7 p-0" onClick={(e) => e.stopPropagation()}>
                                      <MoreVertical className="h-4 w-4" />
                                    </Button>
                                  </DropdownMenuTrigger>
                                  <DropdownMenuContent align="end" side="bottom" collisionPadding={10} className="z-50">
                                    {canEditEpisode(episode) && (
                                      <DropdownMenuItem onClick={() => router.push(`/programmer/episodes/${episode.id}/edit`)}>
                                        <Pencil className="mr-2 h-4 w-4" />
                                        Edit Episode
                                      </DropdownMenuItem>
                                    )}
                                    {episode.attachment_url && (
                                      <DropdownMenuItem onClick={() => handleDownload(episode)}>
                                        <Download className="mr-2 h-4 w-4" />
                                        Download
                                      </DropdownMenuItem>
                                    )}
                                    {currentUserRole && ["content_creator", "content_manager", "evaluator", "admin"].includes(currentUserRole) && (
                                      <DropdownMenuItem onClick={() => handleArchive(episode)} className="text-orange-600">
                                        <Archive className="mr-2 h-4 w-4" />
                                        Archive
                                      </DropdownMenuItem>
                                    )}
                                  </DropdownMenuContent>
                                </DropdownMenu>
                              </div>
                            </div>

                            {/* Card Meta: logged by + initial assessment */}
                            <div className="px-4 sm:px-5 pb-3 flex flex-col sm:flex-row sm:items-center gap-1 sm:gap-4 text-sm text-muted-foreground">
                              <span>Logged by: <span className="text-foreground font-medium">{episode.logged_by_user?.name || "Unknown"}</span></span>
                              {episode.initial_assessment != null && (
                                <span>Content Team Assessment: <span className="font-semibold text-blue-700">{episode.initial_assessment}/10</span></span>
                              )}
                            </div>

                            {/* Card Body + Footer: only shown when episode is expanded */}
                            {expandedEpisodes.has(episode.id) && (
                              <>
                                <div className="px-4 sm:px-5 pb-3">
                                  <RevisionEvaluateList
                                    entityId={episode.id}
                                    entityType="episode"
                                    showDownloads
                                    revisionCount={(episode as any).revision_count || 0}
                                    portalPrefix="programmer"
                                    originalFileName={episode.attachment_name}
                                    originalDate={episode.original_submission_date || episode.created_at}
                                  />
                                </div>

                                <div className="px-4 sm:px-5 py-2.5 sm:py-3 border-t border-slate-100 bg-slate-50/50 flex items-center justify-end gap-1.5 sm:gap-2">
                                  <Button
                                    size="sm"
                                    variant="outline"
                                    onClick={() => setRevisionOpenEpisodeId(revisionOpenEpisodeId === episode.id ? null : episode.id)}
                                  >
                                    <Upload className="h-4 w-4 sm:mr-1.5" />
                                    <span className="hidden sm:inline">Upload Revision</span>
                                  </Button>
                                  {canEditEpisode(episode) && (
                                    <Button size="sm" variant="outline" onClick={() => router.push(`/programmer/episodes/${episode.id}/edit`)}>
                                      <Pencil className="h-4 w-4 sm:mr-1.5" />
                                      <span className="hidden sm:inline">Edit</span>
                                    </Button>
                                  )}
                                </div>

                                {revisionOpenEpisodeId === episode.id && (
                                  <div className="px-4 sm:px-5 py-4 border-t border-slate-200 bg-slate-50">
                                    <EpisodeRevisions
                                      episodeId={episode.id}
                                      canEdit={true}
                                      userRole={currentUserRole || undefined}
                                      evaluateUrl="/programmer/episodes"
                                    />
                                  </div>
                                )}
                              </>
                            )}
                          </div>
                        ))}

                        {/* Archived episodes section */}
                        {project.archivedEpisodes.length > 0 && (
                          <div className="mt-3 border border-dashed border-orange-300 rounded-lg bg-orange-50/50 p-3">
                            <div className="flex items-center gap-2 mb-2">
                              <Archive className="h-4 w-4 text-orange-500" />
                              <span className="text-sm font-medium text-orange-700">
                                Archived ({project.archivedEpisodes.length})
                              </span>
                            </div>
                            <div className="space-y-2">
                              {project.archivedEpisodes.map((episode) => (
                                <div key={episode.id} className="bg-white/80 rounded border border-orange-200 overflow-hidden">
                                  <div
                                    className="flex items-center justify-between px-3 py-2 cursor-pointer hover:bg-orange-50/50"
                                    onClick={() => toggleEpisode(episode.id)}
                                  >
                                    <div className="flex items-center gap-2 min-w-0">
                                      {expandedEpisodes.has(episode.id) ? (
                                        <ChevronDown className="h-3.5 w-3.5 text-orange-400 flex-shrink-0" />
                                      ) : (
                                        <ChevronRight className="h-3.5 w-3.5 text-orange-400 flex-shrink-0" />
                                      )}
                                      <Badge variant="outline" className="text-orange-600 border-orange-300 text-xs">EP {episode.episode_number}</Badge>
                                      <span className="text-sm text-muted-foreground truncate">
                                        {episode.attachment_name || "No attachment"}
                                      </span>
                                      <span className="text-xs text-orange-500 hidden sm:inline">
                                        {episode.archived_at ? formatDate(episode.archived_at) : ""}
                                      </span>
                                    </div>
                                    <div className="flex items-center gap-2 flex-shrink-0">
                                      {episode.attachment_url && (
                                        <Button size="sm" variant="ghost" className="h-7 text-xs" onClick={(e) => { e.stopPropagation(); handleDownload(episode); }}>
                                          <Download className="h-3 w-3 mr-1" />
                                          View
                                        </Button>
                                      )}
                                    </div>
                                  </div>
                                  {expandedEpisodes.has(episode.id) && (
                                    <div className="px-3 pb-3 border-t border-orange-200">
                                      <EpisodeRevisions
                                        episodeId={episode.id}
                                        canEdit={false}
                                        userRole={currentUserRole || undefined}
                                      />
                                    </div>
                                  )}
                                </div>
                              ))}
                            </div>
                          </div>
                        )}
                      </div>
                    )}
                  </div>
                );
              })}
            </div>
          )}

          {filteredEpisodes.length > 0 && debouncedSearchTerm && (
            <div className="text-sm text-muted-foreground">
              Found {filteredEpisodes.length} matching episode(s)
            </div>
          )}

          {/* Load More Projects button */}
          {!debouncedSearchTerm && hasMoreProjects && (
            <div className="flex flex-col items-center gap-2 pt-4">
              <Button
                variant="outline"
                onClick={loadMoreProjects}
                disabled={loadingMore}
                className="w-full max-w-xs"
              >
                {loadingMore ? (
                  <>
                    <Loader2 className="mr-2 h-4 w-4 animate-spin" />
                    Loading more projects...
                  </>
                ) : (
                  "Load More Projects"
                )}
              </Button>
              <p className="text-sm text-muted-foreground">
                Showing {projects.length} of {totalProjects} projects
              </p>
            </div>
          )}
      </div>
      )}
    </div>
  );
}
