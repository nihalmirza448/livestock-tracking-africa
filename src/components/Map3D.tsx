"use client";

import "maplibre-gl/dist/maplibre-gl.css";
import { useEffect, useRef } from "react";
import maplibregl, { type StyleSpecification } from "maplibre-gl";

export type Map3DPoint = { id: string; lon: number; lat: number; color: string; label: string };
export type Map3DLine = { id: string; geometry: GeoJSON.Geometry; color: string; width: number; dashed: boolean; label: string };

type Props = {
  bbox: [number, number, number, number]; // west, south, east, north
  baseTiles: string[];
  baseAttribution: string;
  baseMaxZoom: number;
  labelTiles: string | null;
  overlay: { url: string; south: number; west: number; north: number; east: number; opacity: number } | null;
  boundary: GeoJSON.Feature | null;
  points: Map3DPoint[];
  lines: Map3DLine[];
  exaggeration: number;
};

// Terrain: AWS Open Data terrain tiles (Terrarium encoding, SRTM-based, no key needed).
const TERRAIN = "https://s3.amazonaws.com/elevation-tiles-prod/terrarium/{z}/{x}/{y}.png";
const TERRAIN_ATTR = "Terrain: Mapzen / AWS Open Data (SRTM)";

function buildStyle(p: Props): StyleSpecification {
  const fc = <T,>(items: T[], f: (x: T) => GeoJSON.Feature) => ({ type: "FeatureCollection" as const, features: items.map(f) });
  const style: StyleSpecification = {
    version: 8,
    sources: {
      base: { type: "raster", tiles: p.baseTiles, tileSize: 256, maxzoom: p.baseMaxZoom, attribution: `${p.baseAttribution} · ${TERRAIN_ATTR}` },
      dem: { type: "raster-dem", tiles: [TERRAIN], tileSize: 256, encoding: "terrarium", maxzoom: 14 },
      hill: { type: "raster-dem", tiles: [TERRAIN], tileSize: 256, encoding: "terrarium", maxzoom: 14 },
      points: { type: "geojson", data: fc(p.points, (w) => ({ type: "Feature", properties: { color: w.color, label: w.label }, geometry: { type: "Point", coordinates: [w.lon, w.lat] } })) },
      lines: { type: "geojson", data: fc(p.lines, (l) => ({ type: "Feature", properties: { color: l.color, width: l.width, label: l.label, dashed: l.dashed }, geometry: l.geometry })) },
      ...(p.boundary ? { boundary: { type: "geojson" as const, data: p.boundary } } : {}),
      ...(p.labelTiles ? { labels: { type: "raster" as const, tiles: [p.labelTiles], tileSize: 256 } } : {}),
      ...(p.overlay ? {
        overlay: {
          type: "image" as const, url: p.overlay.url,
          coordinates: [[p.overlay.west, p.overlay.north], [p.overlay.east, p.overlay.north], [p.overlay.east, p.overlay.south], [p.overlay.west, p.overlay.south]],
        },
      } : {}),
    },
    terrain: { source: "dem", exaggeration: p.exaggeration },
    sky: { "sky-color": "#9cc3e6", "horizon-color": "#e8eef4", "fog-color": "#e8eef4", "sky-horizon-blend": 0.6, "horizon-fog-blend": 0.6, "fog-ground-blend": 0.8 },
    layers: [
      { id: "base", type: "raster", source: "base" },
      { id: "hillshade", type: "hillshade", source: "hill", paint: { "hillshade-exaggeration": 0.35, "hillshade-shadow-color": "#1f2937" } },
      ...(p.overlay ? [{ id: "overlay", type: "raster" as const, source: "overlay", paint: { "raster-opacity": p.overlay.opacity, "raster-resampling": "nearest" as const } }] : []),
      ...(p.labelTiles ? [{ id: "labels", type: "raster" as const, source: "labels" }] : []),
      ...(p.boundary ? [{ id: "boundary", type: "line" as const, source: "boundary", paint: { "line-color": "#ffffff", "line-width": 2.5, "line-opacity": 0.9 } }] : []),
      { id: "lines-dashed", type: "line", source: "lines", filter: ["==", ["get", "dashed"], true],
        paint: { "line-color": ["get", "color"], "line-width": ["get", "width"], "line-dasharray": [2, 2] } },
      { id: "lines", type: "line", source: "lines", filter: ["!=", ["get", "dashed"], true],
        layout: { "line-cap": "round", "line-join": "round" }, paint: { "line-color": ["get", "color"], "line-width": ["get", "width"] } },
      { id: "points", type: "circle", source: "points",
        paint: { "circle-radius": 6, "circle-color": ["get", "color"], "circle-stroke-color": "#ffffff", "circle-stroke-width": 1.5, "circle-pitch-alignment": "map" } },
    ],
  };
  return style;
}

/** Tiltable, rotatable 3D view: satellite imagery and the map's layers draped over terrain. */
export default function Map3D(props: Props) {
  const el = useRef<HTMLDivElement>(null);
  const map = useRef<maplibregl.Map | null>(null);

  useEffect(() => {
    const [w, s, e, n] = props.bbox;
    const m = new maplibregl.Map({
      container: el.current!, style: buildStyle(props), bounds: [[w, s], [e, n]],
      fitBoundsOptions: { padding: 24 }, pitch: 60, bearing: -15, maxPitch: 85,
    });
    m.addControl(new maplibregl.NavigationControl({ visualizePitch: true }), "top-right");
    m.addControl(new maplibregl.ScaleControl({}), "bottom-right");
    const popup = (layer: string) => {
      m.on("click", layer, (ev) => {
        const label = ev.features?.[0]?.properties?.label;
        if (!label) return;
        const div = document.createElement("div");
        div.className = "text-xs whitespace-pre-line";
        div.textContent = String(label); // text only: names come from OSM and partners
        new maplibregl.Popup({ maxWidth: "16rem" }).setLngLat(ev.lngLat).setDOMContent(div).addTo(m);
      });
      m.on("mouseenter", layer, () => { m.getCanvas().style.cursor = "pointer"; });
      m.on("mouseleave", layer, () => { m.getCanvas().style.cursor = ""; });
    };
    ["points", "lines", "lines-dashed"].forEach(popup);
    map.current = m;
    return () => { m.remove(); map.current = null; };
    // Created once; later prop changes are applied by the effect below.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  useEffect(() => {
    map.current?.setStyle(buildStyle(props), { diff: true });
  }, [props]);

  return <div ref={el} className="h-[34rem] w-full" />;
}
