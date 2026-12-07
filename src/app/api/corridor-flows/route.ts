import { NextResponse } from "next/server";
import { AREA_ID, isConfigured } from "@/lib/data";
import { createPublicClient } from "@/lib/supabase/public";

export const dynamic = "force-dynamic";

export type CorridorRow = {
  id: string; name: string; status: string; season: string | null; source: string | null;
  geojson: GeoJSON.Geometry;
};
export type CorridorFlowRow = {
  corridor_id: string; week: string; species: string; direction: string;
  head_count: number; submissions: number; registered_herds: number;
};

/** Public corridors and their aggregated weekly flows (no individual herds). */
export async function GET() {
  if (!isConfigured) return NextResponse.json({ corridors: [], flows: [] }, { status: 503 });
  const sb = createPublicClient();
  const { data: corridors, error } = await sb.from("corridors_public")
    .select("id, name, status, season, source, geojson").eq("area_id", AREA_ID);
  if (error) return NextResponse.json({ error: error.message }, { status: 500 });
  const ids = (corridors ?? []).map((c) => c.id);
  const flows: CorridorFlowRow[] = [];
  // PostgREST caps a request at 1,000 rows; page through.
  for (let from = 0; ids.length; from += 1000) {
    const { data, error: e } = await sb.from("corridor_flow_weekly")
      .select("corridor_id, week, species, direction, head_count, submissions, registered_herds")
      .in("corridor_id", ids).order("week").order("corridor_id").order("species").order("direction")
      .range(from, from + 999);
    if (e) return NextResponse.json({ error: e.message }, { status: 500 });
    flows.push(...(data ?? []));
    if (!data || data.length < 1000) break;
  }
  return NextResponse.json({ corridors: corridors ?? [], flows },
    { headers: { "Cache-Control": "public, s-maxage=600, stale-while-revalidate=3600" } });
}
