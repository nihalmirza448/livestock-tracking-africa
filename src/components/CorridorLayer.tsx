"use client";

import { useEffect, useMemo, useState } from "react";
import { GeoJSON, Popup } from "react-leaflet";
import type { Locale, Messages } from "@/lib/i18n";
import type { CorridorFlowRow, CorridorRow } from "@/app/api/corridor-flows/route";

const RAMP: [number, number, number][] = [[253, 230, 138], [245, 158, 11], [220, 38, 38], [127, 29, 29]];
const SPECIES = ["cattle", "sheep", "goats", "camels", "other"] as const;

/** Colour for t in [0, 1] along the traffic ramp. */
export function rampColor(t: number) {
  const x = Math.min(1, Math.max(0, t)) * (RAMP.length - 1);
  const i = Math.min(RAMP.length - 2, Math.floor(x));
  const f = x - i;
  const c = RAMP[i].map((v, k) => Math.round(v + (RAMP[i + 1][k] - v) * f));
  return `rgb(${c.join(",")})`;
}

/** Corridors and weekly flows, the selected week and species, and a play loop over weeks. */
export function useCorridorFlows() {
  const [corridors, setCorridors] = useState<CorridorRow[]>([]);
  const [flows, setFlows] = useState<CorridorFlowRow[]>([]);
  const [species, setSpecies] = useState<string>("all");
  const [weekIdx, setWeekIdx] = useState(-1);
  const [playing, setPlaying] = useState(false);
  const [show, setShow] = useState(true);

  useEffect(() => {
    fetch("/api/corridor-flows").then((r) => (r.ok ? r.json() : { corridors: [], flows: [] }))
      .then((d) => { setCorridors(d.corridors ?? []); setFlows(d.flows ?? []); })
      .catch(() => { setCorridors([]); setFlows([]); });
  }, []);

  const rows = useMemo(() => (species === "all" ? flows : flows.filter((f) => f.species === species)), [flows, species]);
  const weeks = useMemo(() => [...new Set(flows.map((f) => f.week))].sort(), [flows]);
  const idx = weekIdx < 0 || weekIdx >= weeks.length ? weeks.length - 1 : weekIdx;
  const week = weeks[idx] ?? null;

  // Weekly totals per corridor for the selected species, and the busiest week (fixed colour scale).
  const totals = useMemo(() => {
    const m = new Map<string, Map<string, number>>();
    for (const f of rows) {
      const byWeek = m.get(f.corridor_id) ?? new Map<string, number>();
      byWeek.set(f.week, (byWeek.get(f.week) ?? 0) + f.head_count);
      m.set(f.corridor_id, byWeek);
    }
    return m;
  }, [rows]);
  const max = useMemo(() => Math.max(1, ...[...totals.values()].flatMap((w) => [...w.values()])), [totals]);

  useEffect(() => {
    if (!playing || weeks.length < 2) return;
    const t = setInterval(() => setWeekIdx((i) => ((i < 0 ? weeks.length - 1 : i) + 1) % weeks.length), 1200);
    return () => clearInterval(t);
  }, [playing, weeks.length]);

  return { corridors, rows, weeks, idx, week, totals, max, species, setSpecies, setWeekIdx, playing, setPlaying, show, setShow };
}

type State = ReturnType<typeof useCorridorFlows>;

/** Corridor lines inside the map: width and colour by animals counted in the selected week. */
export function CorridorLines({ s, lang, m }: { s: State; lang: Locale; m: Messages }) {
  const fmt = new Intl.NumberFormat(lang === "ar" ? "ar-SD" : "en");
  if (!s.show) return null;
  return (
    <>
      {s.corridors.map((c) => {
        const byWeek = s.totals.get(c.id);
        const n = (s.week && byWeek?.get(s.week)) || 0;
        const t = Math.sqrt(n / s.max);
        const style = n > 0
          ? { color: rampColor(t), weight: 3 + 9 * t, opacity: 0.95 }
          : { color: "#e5e7eb", weight: 2.5, opacity: 0.8, dashArray: "6 6" };
        const thisWeek = s.rows.filter((f) => f.corridor_id === c.id && f.week === s.week);
        const byDir = new Map<string, number>();
        for (const f of thisWeek) byDir.set(f.direction, (byDir.get(f.direction) ?? 0) + f.head_count);
        const herds = thisWeek.reduce((a, f) => Math.max(a, f.registered_herds), 0);
        const series = s.weeks.map((w) => byWeek?.get(w) ?? 0);
        const peak = Math.max(1, ...series);
        return (
          // Key on week, species and colour so react-leaflet restyles the line when they change.
          <GeoJSON key={`${c.id}-${s.week}-${s.species}`} data={c.geojson} style={style}>
            <Popup>
              <div className="text-xs space-y-1 min-w-[12rem]">
                <div className="font-medium">{c.name}</div>
                <div className="text-subtle">
                  {m[`status_${c.status}` as keyof Messages] ?? c.status}
                  {c.season ? ` · ${m[`season_${c.season}` as keyof Messages] ?? c.season}` : ""}
                </div>
                {n > 0 ? (
                  <>
                    <div><span className="font-medium tabular-nums">{fmt.format(n)}</span> {m.animalsThisWeek} ({s.week})</div>
                    <ul className="text-subtle">
                      {[...byDir].sort((a, b) => b[1] - a[1]).map(([d, v]) => (
                        <li key={d}>{m[`dir_${d}` as keyof Messages] ?? d}: <span className="tabular-nums">{fmt.format(v)}</span></li>
                      ))}
                    </ul>
                    {herds > 0 && <div className="text-subtle">{herds} {m.registeredHerds}</div>}
                  </>
                ) : <div className="text-subtle">{m.noFlowsWeek} ({s.week ?? "—"})</div>}
                {series.length > 1 && (
                  <div className="flex items-end gap-px h-8" aria-hidden>
                    {s.weeks.map((w, i) => (
                      <div key={w} title={`${w}: ${fmt.format(series[i])}`} className="w-1.5"
                        style={{ height: `${Math.max(4, (series[i] / peak) * 100)}%`,
                          background: w === s.week ? "#7f1d1d" : "#f59e0b", opacity: series[i] ? 0.9 : 0.2 }} />
                    ))}
                  </div>
                )}
              </div>
            </Popup>
          </GeoJSON>
        );
      })}
    </>
  );
}

/** Week slider, play button, species filter and legend, below the map. */
export function CorridorControls({ s, lang, m }: { s: State; lang: Locale; m: Messages }) {
  const fmt = new Intl.NumberFormat(lang === "ar" ? "ar-SD" : "en");
  return (
    <div className="px-3 py-2 border-t border-line text-xs space-y-2">
      <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
        <span className="font-medium">{m.corridorFlows}</span>
        <label className="flex items-center gap-1">
          <input type="checkbox" checked={s.show} onChange={(e) => s.setShow(e.target.checked)} className="accent-accent" />
          {m.corridors} ({s.corridors.length})
        </label>
        <select value={s.species} onChange={(e) => s.setSpecies(e.target.value)}
          className="rounded border border-line bg-card px-1 py-0.5" aria-label={m.allSpecies}>
          <option value="all">{m.allSpecies}</option>
          {SPECIES.map((sp) => <option key={sp} value={sp}>{m[sp]}</option>)}
        </select>
      </div>
      {s.corridors.length === 0 ? (
        <div className="text-subtle">{m.noCorridors}</div>
      ) : s.weeks.length === 0 ? (
        <div className="text-subtle">{m.noFlowsWeek}</div>
      ) : (
        <div className="grid gap-3 md:grid-cols-[1fr_auto] items-center">
          <div className="flex items-center gap-2">
            <button className="rounded border border-line px-2 py-0.5 min-w-[3.5rem]" disabled={s.weeks.length < 2}
              onClick={() => s.setPlaying(!s.playing)}>{s.playing ? m.pause : m.play}</button>
            <input type="range" min={0} max={s.weeks.length - 1} value={s.idx}
              onChange={(e) => { s.setPlaying(false); s.setWeekIdx(Number(e.target.value)); }}
              className="flex-1 accent-accent" aria-label={m.week} />
            <span className="tabular-nums font-medium min-w-[6.5rem] text-end">{m.week} {s.week}</span>
          </div>
          <div className="space-y-1 min-w-[14rem]">
            <div className="text-subtle">{m.corridorLegend}</div>
            <div className="h-3 rounded" style={{ background: `linear-gradient(to right, ${[0, 0.33, 0.66, 1].map(rampColor).join(", ")})` }} />
            <div className="flex justify-between tabular-nums" dir="ltr">
              <span>{fmt.format(0)}</span><span>{fmt.format(Math.round(s.max / 4))}</span><span>{fmt.format(s.max)}</span>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
