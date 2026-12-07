import { NextRequest, NextResponse } from "next/server";
import { createAdminClient } from "@/lib/supabase/admin";
import { createClient } from "@/lib/supabase/server";

export const dynamic = "force-dynamic";

export async function PATCH(
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  const { id: callReportId } = await params;

  const supabase = await createClient();
  const { data: { user } } = await supabase.auth.getUser();
  if (!user) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });

  const { data: profile } = await supabase
    .from("users")
    .select("role")
    .eq("id", user.id)
    .single();

  if (!profile || !["admin", "management", "executive", "programmer", "management_viewer"].includes(profile.role)) {
    return NextResponse.json({ error: "Forbidden" }, { status: 403 });
  }
  const body = await request.json();
  const { deadline, onAirDate, agreementDate } = body as { deadline?: string | null; onAirDate?: string | null; agreementDate?: string | null };
  // Agreement Date is filled in by the Programming side only; management sees it read-only
  if ("agreementDate" in body && !["programmer", "admin"].includes(profile.role)) {
    return NextResponse.json({ error: "Only the Programming team can set the agreement date" }, { status: 403 });
  }
  if ("agreementDate" in body && agreementDate !== null && !/^\d{4}-\d{2}-\d{2}$/.test(String(agreementDate))) {
    return NextResponse.json({ error: "agreementDate must be a date (YYYY-MM-DD) or null" }, { status: 400 });
  }

  const admin = createAdminClient();

  // Update deadline → negotiations.expected_completion_date (upsert)
  if ("deadline" in body) {
    const { data: existing } = await admin
      .from("negotiations")
      .select("id")
      .eq("call_report_id", callReportId)
      .single();

    if (existing) {
      await admin
        .from("negotiations")
        .update({ expected_completion_date: deadline ?? null })
        .eq("call_report_id", callReportId);
    } else {
      await admin
        .from("negotiations")
        .insert({ call_report_id: callReportId, expected_completion_date: deadline ?? null });
    }
  }

  // Update onAirDate → call_reports.aired_date
  if ("onAirDate" in body) {
    await admin
      .from("call_reports")
      .update({ aired_date: onAirDate ?? null })
      .eq("id", callReportId);
  }

  // Update agreementDate → call_reports.agreement_date (typed in on the Content Aging sheet)
  if ("agreementDate" in body) {
    const { error } = await admin
      .from("call_reports")
      .update({ agreement_date: agreementDate ?? null })
      .eq("id", callReportId);
    if (error) return NextResponse.json({ error: "Failed to save the agreement date" }, { status: 500 });
  }

  return NextResponse.json({ ok: true });
}
