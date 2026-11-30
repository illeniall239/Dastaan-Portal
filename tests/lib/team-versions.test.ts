import { describe, it, expect } from "vitest";
import { countVersions, countTeamVersions, pickPerVersion } from "@/lib/evaluations/team-versions";

const ev = (id: string, episode_id: string, revision_id: string | null, evaluator_id: string, submitted_at: string) =>
  ({ id, episode_id, revision_id, evaluator_id, submitted_at });

describe("team evaluated versions", () => {
  // Ammar (member) and Humera (head) both graded EP1 original; Humera also graded EP1 Rev 1
  const rows = [
    ev("a", "ep1", null, "ammar", "2026-11-30"),
    ev("h", "ep1", null, "humera", "2026-10-01"),
    ev("h2", "ep1", "rev1", "humera", "2026-11-01"),
  ];

  it("counts each version once", () => {
    expect(countVersions(rows)).toBe(2);
  });

  it("counts per team across teams", () => {
    expect(countTeamVersions([
      { team_id: "cd", episode_id: "ep1", revision_id: null },
      { team_id: "cd", episode_id: "ep1", revision_id: null },
      { team_id: "prog", episode_id: "ep1", revision_id: null },
    ])).toBe(2);
  });

  it("keeps the head's evaluation over a later member's", () => {
    const picked = pickPerVersion(rows, new Set(["humera"]));
    expect(picked.map((r) => r.id).sort()).toEqual(["h", "h2"]);
  });

  it("keeps the latest when neither is the head", () => {
    expect(pickPerVersion(rows.slice(0, 2), new Set()).map((r) => r.id)).toEqual(["a"]);
  });
});
