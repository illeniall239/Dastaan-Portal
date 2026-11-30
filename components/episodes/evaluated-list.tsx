"use client";

import { useEffect, useMemo, useState } from "react";
import Link from "next/link";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { ChevronDown, ChevronRight, ClipboardCheck, Search } from "lucide-react";
import { formatDate } from "@/lib/utils/format-date";

const DECISIONS: Record<string, string> = {
  approve: "Approved",
  needs_revision: "Needs revision",
  reject: "Rejected",
};

/**
 * The Evaluated tab on Scripts & Episodes: every episode version the viewer's team has evaluated
 * (GET /api/episodic-evaluations), grouped by project, with View and, where allowed, Edit.
 * basePath is the portal's episode page, e.g. "/programmer/episodes".
 */
export function EvaluatedList({ basePath }: { basePath: string }) {
  const [rows, setRows] = useState<any[] | null>(null);
  const [search, setSearch] = useState("");
  const [open, setOpen] = useState<Set<string>>(new Set());

  useEffect(() => {
    fetch("/api/episodic-evaluations", { cache: "no-store" })
      .then((r) => r.json())
      .then((d) => setRows(d.data || []))
      .catch(() => setRows([]));
  }, []);

  const projects = useMemo(() => {
    const q = search.trim().toLowerCase();
    const map = new Map<string, { name: string; writer?: string; evals: any[] }>();
    for (const r of rows || []) {
      const ep = r.episode;
      const name = ep?.call_report?.working_title || ep?.story?.title || "Untitled";
      if (q && !name.toLowerCase().includes(q)) continue;
      const key = ep?.call_report_id || ep?.story_id || r.episode_id;
      if (!map.has(key)) map.set(key, { name, writer: ep?.call_report?.writer_name, evals: [] });
      map.get(key)!.evals.push(r);
    }
    for (const p of map.values()) {
      p.evals.sort((a, b) =>
        a.episode.episode_number - b.episode.episode_number
        || (a.revision?.revision_number ?? 0) - (b.revision?.revision_number ?? 0));
    }
    return [...map.entries()].sort((a, b) => a[1].name.localeCompare(b[1].name));
  }, [rows, search]);

  const toggle = (key: string) =>
    setOpen((prev) => {
      const next = new Set(prev);
      if (next.has(key)) next.delete(key);
      else next.add(key);
      return next;
    });

  const href = (r: any, edit: boolean) => {
    const params = new URLSearchParams();
    if (r.revision_id) params.set("revision_id", r.revision_id);
    if (edit) params.set("edit", "1");
    return `${basePath}/${r.episode_id}${params.toString() ? `?${params}` : ""}`;
  };

  if (rows === null) {
    return (
      <div className="space-y-4">
        {[1, 2, 3].map((i) => <div key={i} className="h-16 bg-slate-100 rounded-lg animate-pulse" />)}
      </div>
    );
  }

  return (
    <div className="space-y-4">
      <div className="relative max-w-md">
        <Search className="absolute left-3 top-1/2 -translate-y-1/2 text-gray-400 h-4 w-4" />
        <Input placeholder="Search projects..." value={search} onChange={(e) => setSearch(e.target.value)} className="pl-10" />
      </div>

      {projects.length === 0 ? (
        <div className="text-center py-12 bg-white rounded-lg border">
          <ClipboardCheck className="mx-auto h-10 w-10 text-gray-400 mb-3" />
          <h3 className="text-base font-semibold">No evaluated scripts{search ? " match your search" : " yet"}</h3>
        </div>
      ) : (
        <div className="space-y-3">
          {projects.map(([key, p]) => (
            <div key={key} className="bg-white rounded-lg border shadow-sm overflow-hidden">
              <div
                className="px-4 py-3 flex items-center justify-between bg-slate-50 hover:bg-slate-100 cursor-pointer"
                onClick={() => toggle(key)}
              >
                <div className="flex items-center gap-3 min-w-0">
                  {open.has(key) ? <ChevronDown className="h-5 w-5 text-slate-600 shrink-0" /> : <ChevronRight className="h-5 w-5 text-slate-600 shrink-0" />}
                  <span className="font-semibold">{p.name}</span>
                  {p.writer && <span className="text-sm text-muted-foreground hidden sm:inline">by {p.writer}</span>}
                </div>
                <span className="text-sm text-muted-foreground shrink-0">{p.evals.length} evaluated</span>
              </div>

              {open.has(key) && (
                <div className="divide-y">
                  {p.evals.map((r) => (
                    <div key={r.id} className="px-4 py-3 flex items-center gap-3 flex-wrap">
                      <Badge variant="outline" className="font-semibold">EP {r.episode.episode_number}</Badge>
                      <Badge variant="secondary" className="text-xs">
                        {r.revision?.revision_number ? `Rev ${r.revision.revision_number}` : "Original"}
                      </Badge>
                      <span className="text-sm">{r.evaluator?.name || "Unknown"}</span>
                      <span className="text-sm font-bold">{r.overall_average != null ? `${Number(r.overall_average).toFixed(1)}/10` : "—"}</span>
                      {r.decision && <Badge variant="outline" className="text-xs">{DECISIONS[r.decision] || r.decision}</Badge>}
                      <span className="text-xs text-muted-foreground">
                        {formatDate(r.original_submission_date ?? r.submitted_at ?? r.created_at)}
                      </span>
                      <div className="ml-auto flex gap-2">
                        <Button size="sm" variant="outline" asChild>
                          <Link href={href(r, false)}>View</Link>
                        </Button>
                        {r.can_edit && (
                          <Button size="sm" asChild className="bg-[#224794] hover:bg-[#1a3670]">
                            <Link href={href(r, true)}>Edit</Link>
                          </Button>
                        )}
                      </div>
                    </div>
                  ))}
                </div>
              )}
            </div>
          ))}
        </div>
      )}
    </div>
  );
}
