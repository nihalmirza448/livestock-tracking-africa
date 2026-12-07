"use client";

import "leaflet/dist/leaflet.css";
import { useEffect, useMemo, useState } from "react";
import { CircleMarker, GeoJSON, ImageOverlay, MapContainer, Popup, Rectangle, TileLayer, useMapEvents } from "react-leaflet";
import type { LatLngBoundsExpression, LeafletMouseEvent } from "leaflet";
import type { Feature } from "geojson";
import type { PilotArea } from "@/lib/data";
import type { Locale, Messages } from "@/lib/i18n";
import { LAYERS, colorFor, type GridResponse, type Layer } from "@/lib/layers";
import { CorridorControls, CorridorLines, rampColor, useCorridorFlows } from "./CorridorLayer";
import dynamic from "next/dynamic";
import type { Map3DLine, Map3DPoint } from "./Map3D";

// MapLibre is large; load it only when the 3D view is opened.
const Map3D = dynamic(() => import("./Map3D"), { ssr: false, loading: () => <div className="h-[34rem] w-full bg-muted" /> });

type Props = { area: PilotArea; lang: Locale; m: Messages; sourceNames: Record<string, string> };

type WaterPoint = {
  id: string; name: string | null; name_ar: string | null; kind: string; source: string | null;
  lon: number; lat: number;
  latest: { obs_date: string; water_fraction: number | null } | null;
  history: { obs_date: string; water_fraction: number | null }[];
};

const PX = 4; // image pixels per cell edge

type Basemap = "satellite" | "daily" | "streets";

// Esri World Imagery: high-resolution imagery where ground objects are visible.
const ESRI_IMAGERY = "https://server.arcgisonline.com/ArcGIS/rest/services/World_Imagery/MapServer/tile/{z}/{y}/{x}";
const ESRI_IMAGERY_ATTR = "Tiles &copy; Esri &mdash; Source: Esri, Maxar, Earthstar Geographics, and the GIS User Community";
// Rural Sudan has Esri imagery only to about zoom 17; deeper tiles say "Map data not yet available".
// Enlarge zoom-17 tiles beyond that instead of showing blank tiles.
const ESRI_NATIVE_MAX = 17;
// Esri reference layer: borders and place names, drawn on top of imagery.
const ESRI_LABELS = "https://server.arcgisonline.com/ArcGIS/rest/services/Reference/World_Boundaries_and_Places/MapServer/tile/{z}/{y}/{x}";
// NASA GIBS: VIIRS true-colour imagery for a given day (250 m, available since 2015-11-24).
const GIBS_FIRST = "2015-11-24";
const gibsUrl = (date: string) =>
  `https://gibs.earthdata.nasa.gov/wmts/epsg3857/best/VIIRS_SNPP_CorrectedReflectance_TrueColor/default/${date}/GoogleMapsCompatible_Level9/{z}/{y}/{x}.jpg`;
const GIBS_ATTR = "Imagery &copy; NASA EOSDIS GIBS (VIIRS SNPP true colour)";
const OSM = "https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png";
const OSM_ATTR = '&copy; <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a>';

const merc = (lat: number) => Math.log(Math.tan(Math.PI / 4 + (lat * Math.PI) / 360));
const invMerc = (y: number) => ((2 * Math.atan(Math.exp(y)) - Math.PI / 2) * 180) / Math.PI;

/** Draw the grid to an image in Web Mercator so cells land exactly under the base map. */
function render(res: GridResponse, layer: Layer): { url: string; bounds: LatLngBoundsExpression } {
  const { nx, ny, west, south, dx, dy, values } = res.grid;
  const north = south + ny * dy;
  const east = west + nx * dx;
  const w = nx * PX;
  const h = Math.max(ny * PX, 64);
  const canvas = document.createElement("canvas");
  canvas.width = w;
  canvas.height = h;
  const ctx = canvas.getContext("2d")!;
  const img = ctx.createImageData(w, h);
  const yN = merc(north);
  const yS = merc(south);
  for (let j = 0; j < h; j++) {
    const lat = invMerc(yN + ((j + 0.5) / h) * (yS - yN));
    const row = Math.min(ny - 1, Math.max(0, Math.floor((north - lat) / dy)));
    for (let i = 0; i < w; i++) {
      const col = Math.min(nx - 1, Math.floor(i / PX));
      const v = values[row * nx + col];
      const o = (j * w + i) * 4;
      if (v === null || v === undefined) {
        img.data[o + 3] = 0;
        continue;
      }
      const [r, g, b] = colorFor(v, res.domain, layer.ramp);
      img.data[o] = r;
      img.data[o + 1] = g;
      img.data[o + 2] = b;
      img.data[o + 3] = 255;
    }
  }
  ctx.putImageData(img, 0, 0);
  return { url: canvas.toDataURL(), bounds: [[south, west], [north, east]] };
}

function cellValue(res: GridResponse, lat: number, lng: number): number | null | undefined {
  const { nx, ny, west, south, dx, dy, values } = res.grid;
  const col = Math.floor((lng - west) / dx);
  const row = Math.floor((south + ny * dy - lat) / dy);
  if (col < 0 || col >= nx || row < 0 || row >= ny) return undefined;
  return values[row * nx + col];
}

function Probe({ onMove, onClick }: { onMove: (e: LeafletMouseEvent) => void; onClick: (e: LeafletMouseEvent) => void }) {
  useMapEvents({ mousemove: onMove, click: onClick, mouseout: () => onMove(null as unknown as LeafletMouseEvent) });
  return null;
}

export default function IndicatorMap({ area, lang, m, sourceNames }: Props) {
  const [layerId, setLayerId] = useState(LAYERS[0].id);
  const [date, setDate] = useState<string | null>(null);
  const [res, setRes] = useState<GridResponse | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const [opacity, setOpacity] = useState(0.55);
  const [basemap, setBasemap] = useState<Basemap>("satellite");
  const [labels, setLabels] = useState(true);
  const [showData, setShowData] = useState(true);
  const [probe, setProbe] = useState<{ lat: number; lng: number; v: number | null | undefined } | null>(null);
  const [waterPoints, setWaterPoints] = useState<WaterPoint[]>([]);
  const [showPoints, setShowPoints] = useState(true);
  const [view3d, setView3d] = useState(false);
  const [exaggeration, setExaggeration] = useState(2);
  const corridors = useCorridorFlows();
  const layer = LAYERS.find((l) => l.id === layerId)!;

  useEffect(() => {
    let live = true;
    setLoading(true);
    setError(null);
    const q = new URLSearchParams({ layer: layerId, ...(date ? { date } : {}) });
    fetch(`/api/grid?${q}`)
      .then(async (r) => (r.ok ? r.json() : Promise.reject((await r.json()).error ?? r.statusText)))
      .then((d: GridResponse) => { if (live) { setRes(d); setDate(d.date); } })
      .catch((e) => { if (live) { setRes(null); setError(String(e)); } })
      .finally(() => live && setLoading(false));
    return () => { live = false; };
  }, [layerId, date]);

  useEffect(() => {
    fetch("/api/water-points").then((r) => (r.ok ? r.json() : [])).then(setWaterPoints).catch(() => setWaterPoints([]));
  }, []);

  const image = useMemo(() => (res ? render(res, layer) : null), [res, layer]);
  const pointColor = (wp: WaterPoint) => {
    const f = wp.latest?.water_fraction;
    if (f === null || f === undefined) return "#9ca3af";
    const [r, g, b] = colorFor(f, [0, 1], LAYERS.find((l) => l.id === "surface_water")!.ramp);
    return `rgb(${r},${g},${b})`;
  };
  const fmt = new Intl.NumberFormat(lang === "ar" ? "ar-SD" : "en", { maximumFractionDigits: layer.digits });
  const dates = res?.dates ?? [];
  const idx = res ? dates.indexOf(res.date) : -1;
  const daysBehind = res ? Math.floor((Date.now() - new Date(dates[dates.length - 1] + "T00:00:00Z").getTime()) / 86_400_000) : null;
  const bbox: LatLngBoundsExpression = [[area.min_lat, area.min_lon], [area.max_lat, area.max_lon]];
  const boundary = area.boundary_geojson as Feature | null;
  const cadenceKey = `cadence_${layer.cadence.replace("-", "")}` as keyof Messages;

  const today = new Date().toISOString().slice(0, 10);
  // Daily imagery for the selected date, clamped to the period GIBS covers.
  const imageryDate = res && res.date >= GIBS_FIRST ? (res.date > today ? today : res.date) : today;

  // Inputs for the 3D view, from the same state as the 2D map.
  const points3d = useMemo<Map3DPoint[]>(() => (showPoints ? waterPoints.map((wp) => ({
    id: wp.id, lon: wp.lon, lat: wp.lat, color: pointColor(wp),
    label: [(lang === "ar" ? wp.name_ar : null) ?? wp.name ?? wp.kind, wp.kind,
      wp.latest && wp.latest.water_fraction !== null
        ? `${Math.round(wp.latest.water_fraction * 100)}% ${m.waterFraction} · ${wp.latest.obs_date}` : m.noObservation].join("\n"),
  })) : []), [waterPoints, showPoints, lang, m]);
  const lines3d = useMemo<Map3DLine[]>(() => (corridors.show ? corridors.corridors.map((c) => {
    const n = (corridors.week && corridors.totals.get(c.id)?.get(corridors.week)) || 0;
    const t = Math.sqrt(n / corridors.max);
    return {
      id: c.id, geometry: c.geojson, dashed: n === 0,
      color: n > 0 ? rampColor(t) : "#e5e7eb", width: n > 0 ? 3 + 9 * t : 2.5,
      label: `${c.name}\n${n > 0 ? `${n} ${m.animalsThisWeek} (${corridors.week})` : m.noFlowsWeek}`,
    };
  }) : []), [corridors.show, corridors.corridors, corridors.totals, corridors.week, corridors.max, m]);
  const base3d = basemap === "daily"
    ? { tiles: [gibsUrl(imageryDate)], attr: GIBS_ATTR.replace(/&copy;/g, "©"), max: 9 }
    : basemap === "streets"
      ? { tiles: ["a", "b", "c"].map((d) => OSM.replace("{s}", d)), attr: OSM_ATTR.replace(/<[^>]+>/g, ""), max: 19 }
      : { tiles: [ESRI_IMAGERY], attr: ESRI_IMAGERY_ATTR.replace(/&copy;/g, "©").replace(/&mdash;/g, "—"), max: ESRI_NATIVE_MAX };
  const overlay3d = useMemo(() => {
    if (!image || !showData) return null;
    const [[south, west], [north, east]] = image.bounds as [[number, number], [number, number]];
    return { url: image.url, south, west, north, east, opacity };
  }, [image, showData, opacity]);

  const onMove = (e: LeafletMouseEvent | null) => {
    if (!e || !res) return setProbe(null);
    setProbe({ lat: e.latlng.lat, lng: e.latlng.lng, v: cellValue(res, e.latlng.lat, e.latlng.lng) });
  };

  return (
    <div className="rounded-lg border border-line bg-card overflow-hidden">
      <div className="flex flex-wrap gap-1 p-2 border-b border-line" role="tablist" aria-label={m.mapLayers}>
        {LAYERS.map((l) => (
          <button
            key={l.id}
            role="tab"
            aria-selected={l.id === layerId}
            onClick={() => { setLayerId(l.id); setDate(null); }}
            className={`text-xs rounded-full px-3 py-1 border ${l.id === layerId ? "bg-foreground text-background border-foreground" : "border-line hover:bg-muted"}`}
          >
            <span className="inline-block w-2 h-2 rounded-full me-1 align-middle" style={{ background: l.ramp[Math.floor(l.ramp.length * 0.7)] }} />
            {m[l.variable as keyof Messages] ?? l.variable}
          </button>
        ))}
      </div>

      <div className="flex flex-wrap items-center gap-x-4 gap-y-1 px-2 py-1.5 border-b border-line text-xs">
        <span className="text-subtle">{m.basemap}:</span>
        {(["satellite", "daily", "streets"] as Basemap[]).map((b) => (
          <label key={b} className="flex items-center gap-1">
            <input type="radio" name="basemap" checked={basemap === b} onChange={() => setBasemap(b)} className="accent-accent" />
            {m[`basemap_${b}` as keyof Messages]}
            {b === "daily" && basemap === "daily" && <span className="text-subtle tabular-nums">({imageryDate})</span>}
          </label>
        ))}
        <label className="flex items-center gap-1 ms-auto">
          <input type="checkbox" checked={labels} onChange={(e) => setLabels(e.target.checked)} className="accent-accent" disabled={basemap === "streets"} />
          {m.labels}
        </label>
        <label className="flex items-center gap-1">
          <input type="checkbox" checked={showData} onChange={(e) => setShowData(e.target.checked)} className="accent-accent" />
          {m.showData}
        </label>
        <label className="flex items-center gap-1">
          <input type="checkbox" checked={showPoints} onChange={(e) => setShowPoints(e.target.checked)} className="accent-accent" />
          {m.waterPoints} ({waterPoints.length})
        </label>
        <label className="flex items-center gap-1 font-medium">
          <input type="checkbox" checked={view3d} onChange={(e) => setView3d(e.target.checked)} className="accent-accent" />
          {m.view3d}
        </label>
        {view3d && (
          <label className="flex items-center gap-1">
            {m.terrainHeight}
            <input type="range" min={1} max={5} step={0.5} value={exaggeration}
              onChange={(e) => setExaggeration(Number(e.target.value))} className="w-16 accent-accent" />
            <span className="tabular-nums">×{exaggeration}</span>
          </label>
        )}
        <span className="text-subtle hidden sm:inline">{view3d ? m.hint3d : m.zoomHint}</span>
      </div>

      <div className="relative">
        {view3d ? (
          <Map3D bbox={[area.min_lon, area.min_lat, area.max_lon, area.max_lat]}
            baseTiles={base3d.tiles} baseAttribution={base3d.attr} baseMaxZoom={base3d.max}
            labelTiles={labels && basemap !== "streets" ? ESRI_LABELS : null}
            overlay={overlay3d} boundary={boundary} points={points3d} lines={lines3d} exaggeration={exaggeration} />
        ) : (
        <MapContainer bounds={bbox} boundsOptions={{ padding: [16, 16] }} scrollWheelZoom preferCanvas className="h-[34rem] w-full">
          {basemap === "satellite" && <TileLayer key="esri" attribution={ESRI_IMAGERY_ATTR} url={ESRI_IMAGERY} maxNativeZoom={ESRI_NATIVE_MAX} maxZoom={19} />}
          {basemap === "daily" && (
            <TileLayer key={`gibs-${imageryDate}`} attribution={GIBS_ATTR} url={gibsUrl(imageryDate)} maxNativeZoom={9} maxZoom={14} />
          )}
          {basemap === "streets" && <TileLayer key="osm" attribution={OSM_ATTR} url={OSM} maxZoom={19} />}
          {image && showData && <ImageOverlay url={image.url} bounds={image.bounds} opacity={opacity} className="pixelated" zIndex={300} />}
          {labels && basemap !== "streets" && <TileLayer key="labels" url={ESRI_LABELS} maxZoom={19} zIndex={400} />}
          {boundary ? (
            <GeoJSON key={basemap} data={boundary} style={{ color: basemap === "streets" ? "#1c1917" : "#ffffff", weight: 2.5, opacity: 0.9, fill: false }} />
          ) : (
            <Rectangle bounds={bbox} pathOptions={{ color: basemap === "streets" ? "#1c1917" : "#ffffff", weight: 1.5, fill: false, dashArray: "6 4" }} />
          )}
          <CorridorLines s={corridors} lang={lang} m={m} />
          {showPoints && waterPoints.map((wp) => (
            <CircleMarker key={wp.id} center={[wp.lat, wp.lon]} radius={6}
              pathOptions={{ color: "#ffffff", weight: 1.5, fillColor: pointColor(wp), fillOpacity: 0.95 }}>
              <Popup>
                <div className="text-xs space-y-1 min-w-[10rem]">
                  <div className="font-medium">{(lang === "ar" ? wp.name_ar : null) ?? wp.name ?? wp.kind}</div>
                  <div className="text-subtle">{wp.kind}{wp.source === "osm_provisional" ? ` · ${m.provisionalPoints}` : ""}</div>
                  {wp.latest && wp.latest.water_fraction !== null ? (
                    <div>{Math.round(wp.latest.water_fraction * 100)}% {m.waterFraction} · {wp.latest.obs_date}</div>
                  ) : <div className="text-subtle">{m.noObservation}</div>}
                  {wp.history.length > 1 && (
                    <div className="flex items-end gap-px h-8" aria-hidden>
                      {wp.history.slice().reverse().map((h) => (
                        <div key={h.obs_date} title={`${h.obs_date}: ${h.water_fraction === null ? "—" : Math.round(h.water_fraction * 100) + "%"}`}
                          className="w-2 bg-accent" style={{ height: `${Math.max(4, (h.water_fraction ?? 0) * 100)}%`, opacity: h.water_fraction === null ? 0.2 : 0.9 }} />
                      ))}
                    </div>
                  )}
                </div>
              </Popup>
            </CircleMarker>
          ))}
          <Probe onMove={onMove} onClick={onMove} />
        </MapContainer>
        )}
        {(loading || error) && (
          <div className="absolute inset-x-0 top-0 z-[500] p-2 text-xs text-center bg-card/90">
            {loading ? "…" : error === "no grids yet" ? m.noData : error}
          </div>
        )}
        <div className="absolute bottom-2 start-2 z-[500] rounded bg-card/95 border border-line px-2 py-1 text-xs min-w-[11rem]">
          {probe ? (
            <>
              <div className="font-medium tabular-nums">
                {probe.v === null || probe.v === undefined ? m.noDataCell : `${fmt.format(probe.v)} ${res?.unit ?? ""}`}
              </div>
              <div className="text-subtle tabular-nums" dir="ltr">{probe.lat.toFixed(2)}°N {probe.lng.toFixed(2)}°E</div>
            </>
          ) : (
            <span className="text-subtle">{m.hoverHint}</span>
          )}
        </div>
      </div>

      <CorridorControls s={corridors} lang={lang} m={m} />

      <div className="p-3 grid gap-3 md:grid-cols-[1fr_auto] items-start text-xs border-t border-line">
        <div className="space-y-2">
          <div className="flex items-center gap-2">
            <button className="rounded border border-line px-2 py-0.5 disabled:opacity-40" disabled={idx <= 0}
              onClick={() => setDate(dates[idx - 1])} aria-label={m.previous}>{lang === "ar" ? "›" : "‹"}</button>
            <input type="range" min={0} max={Math.max(0, dates.length - 1)} value={Math.max(0, idx)}
              onChange={(e) => setDate(dates[Number(e.target.value)])} className="flex-1 accent-accent" aria-label={m.date} />
            <button className="rounded border border-line px-2 py-0.5 disabled:opacity-40" disabled={idx < 0 || idx >= dates.length - 1}
              onClick={() => setDate(dates[idx + 1])} aria-label={m.next}>{lang === "ar" ? "‹" : "›"}</button>
            <span className="tabular-nums font-medium min-w-[6.5rem] text-end">
              {res?.date ?? "—"}{res?.period_end ? ` → ${res.period_end}` : ""}
            </span>
          </div>
          <div className="text-subtle">
            {m[cadenceKey]}
            {daysBehind !== null && layer.cadence !== "static" && ` · ${m.latest}: ${dates[dates.length - 1]} (${m.daysBehind.replace("{n}", String(daysBehind))})`}
            {res && (
              <>
                {" · "}{m.source}: {sourceNames[res.source] ?? res.source}
                {res.usedFallback && <span className="text-warn"> ({m.fallbackShort})</span>}
              </>
            )}
            {dates.length > 0 && ` · ${dates.length} ${m.datesAvailable}`}
          </div>
        </div>

        <div className="space-y-1 min-w-[14rem]">
          <div className="flex justify-between text-subtle">
            <span>{m.legend} ({res?.unit ?? layer.unit})</span>
            <label className="flex items-center gap-1">
              {m.opacity}
              <input type="range" min={0.2} max={1} step={0.05} value={opacity} onChange={(e) => setOpacity(Number(e.target.value))} className="w-16 accent-accent" />
            </label>
          </div>
          <div className="h-3 rounded" style={{ background: `linear-gradient(to right, ${layer.ramp.join(", ")})` }} />
          <div className="flex justify-between tabular-nums" dir="ltr">
            {res ? (
              <>
                <span>{fmt.format(res.domain[0])}</span>
                <span>{fmt.format((res.domain[0] + res.domain[1]) / 2)}</span>
                <span>{fmt.format(res.domain[1])}{layer.domain ? "+" : ""}</span>
              </>
            ) : <span>—</span>}
          </div>
          <div className="text-subtle">{m.noDataLegend}</div>
        </div>
      </div>
    </div>
  );
}
