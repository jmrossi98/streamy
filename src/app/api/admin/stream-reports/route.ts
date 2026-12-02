import { NextResponse } from "next/server";
import { getSession, requireAdmin } from "@/lib/auth";
import { getStreamReports } from "@/lib/streamReports";

/** The Streaming tab's stream reports: ?days=1|7, ?live=1 for live TV only. */
export const dynamic = "force-dynamic";
export const runtime = "nodejs";

export async function GET(request: Request) {
  if (!(await requireAdmin(await getSession()))) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 403 });
  }
  const url = new URL(request.url);
  const days = Number(url.searchParams.get("days") ?? "1") || 1;
  const liveOnly = url.searchParams.get("live") !== "0";
  return NextResponse.json(await getStreamReports({ days, liveOnly }));
}
