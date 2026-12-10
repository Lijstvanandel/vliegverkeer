import React, { useEffect, useRef } from 'react';
import L from 'leaflet';
import 'leaflet/dist/leaflet.css';
import {
  AdjacentBoundariesCollection,
  AllHistoryHeatmapResponse,
  MunicipalityBoundaryFeature,
  PassageWithTrack,
  RadarMode,
} from '../types/radar';
import { getAltitudeColor } from '../lib/geoUtils';
import {
  heatmapCellPolygonGeoJson,
  isPointInsideBoundary,
  latLonToHeatmapCell,
} from '../lib/heatmap';

export interface RadarGeoJsonSnapshot {
  tracksGeoJson: { type: string; features: any[] };
  approachingTracksGeoJson: { type: string; features: any[] };
  aircraftGeoJson: { type: string; features: any[] };
}

interface LeafletRadarCanvasProps {
  boundary: MunicipalityBoundaryFeature;
  adjacentBoundaries?: AdjacentBoundariesCollection;
  bounds: [[number, number], [number, number]];
  mode: RadarMode;
  basemap: 'dark' | 'pdok' | 'satellite';
  showTracks: boolean;
  showHeatmap: boolean;
  heatmapData: AllHistoryHeatmapResponse | null;
  heatmapCellLookup: Map<string, number>;
  historySnapshot: RadarGeoJsonSnapshot | null;
  passages: PassageWithTrack[];
  approachingPassages: PassageWithTrack[];
  selectedPassageId: string | null;
  clockOffsetMs: number;
  recenterNonce: number;
  buildGeoJsonSnapshot: (
    targetMode: RadarMode,
    nowSyncedMs: number,
    dtFrameSec: number,
    currentPassages: PassageWithTrack[],
    currentApproaching: PassageWithTrack[],
    currentSelectedId: string | null,
    tracksEnabled: boolean,
    currentPlayheadMs: number
  ) => RadarGeoJsonSnapshot;
  buildAircraftPopupHtml: (props: any) => string;
  onSelectPassage: (id: string | null) => void;
  onHoveredHeatInfo: (
    info: { key: string; count: number; nearbyMaxCount: number } | null
  ) => void;
}

function getHeatmapCellColor(weight: number): string {
  if (weight >= 0.84) return '#ef4444';
  if (weight >= 0.6) return '#f97316';
  if (weight >= 0.34) return '#f59e0b';
  if (weight >= 0.16) return '#10b981';
  return '#38bdf8';
}

function escapeHtmlText(input: string): string {
  return input
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function buildAircraftIconHtml(props: any): string {
  const isHeli = props.icon_name === 'icon-heli';
  const isSelected = Number(props.selected) === 1;
  const color = props.icon_color || '#38bdf8';
  const track = Number(props.resolved_track) || 0;
  const size = isSelected ? 30 : 24;
  const lines = String(props.label || props.callsign || '').split('\n');
  const line1 = escapeHtmlText(lines[0] || '');
  const line2 = escapeHtmlText(lines[1] || '');

  const svgShape = isHeli
    ? `<ellipse cx="32" cy="28" rx="8" ry="14" fill="${color}" stroke="#060e0a" stroke-width="2.5" />
       <rect x="29" y="38" width="6" height="20" fill="${color}" stroke="#060e0a" stroke-width="2" />
       <rect x="23" y="54" width="18" height="4" fill="${color}" stroke="#060e0a" stroke-width="1.5" />
       <g transform="translate(32 26) rotate(45)">
         <rect x="-26" y="-2.5" width="52" height="5" fill="${color}" stroke="#060e0a" stroke-width="1.5" />
         <rect x="-2.5" y="-26" width="5" height="52" fill="${color}" stroke="#060e0a" stroke-width="1.5" />
       </g>`
    : `<path d="M32 4 L36 18 L58 34 L58 40 L36 32 L36 48 L46 56 L46 60 L32 56 L18 60 L18 56 L28 48 L28 32 L6 40 L6 34 L28 18 Z" fill="${color}" stroke="#060e0a" stroke-width="3" stroke-linejoin="round" />`;

  const halo = isSelected
    ? `<div style="position:absolute;left:50%;top:50%;width:40px;height:40px;transform:translate(-50%,-50%);border-radius:9999px;background:rgba(245,158,11,0.16);border:1.5px solid #fbbf24;pointer-events:none;"></div>`
    : '';

  return `<div style="position:relative;width:44px;height:44px;display:flex;align-items:center;justify-content:center;cursor:pointer;">
    ${halo}
    <svg width="${size}" height="${size}" viewBox="0 0 64 64" style="transform:rotate(${track.toFixed(1)}deg);filter:drop-shadow(0 1px 2px rgba(6,14,10,0.9));display:block;">
      ${svgShape}
    </svg>
    <div style="position:absolute;top:36px;left:50%;transform:translateX(-50%);white-space:nowrap;text-align:center;font-family:'Inter',sans-serif;font-size:10.5px;line-height:1.15;font-weight:600;color:#f5f6f4;text-shadow:0 0 3px #060e0a,0 0 5px #060e0a,1px 1px 0 #060e0a,-1px -1px 0 #060e0a;pointer-events:none;font-variant-numeric:tabular-nums;">
      <div>${line1}</div>
      ${line2 ? `<div style="color:#d6e3dc;font-size:10px;">${line2}</div>` : ''}
    </div>
  </div>`;
}

export const LeafletRadarCanvas: React.FC<LeafletRadarCanvasProps> = ({
  boundary,
  adjacentBoundaries,
  bounds,
  mode,
  basemap,
  showTracks,
  showHeatmap,
  heatmapData,
  heatmapCellLookup,
  historySnapshot,
  passages,
  approachingPassages,
  selectedPassageId,
  clockOffsetMs,
  recenterNonce,
  buildGeoJsonSnapshot,
  buildAircraftPopupHtml,
  onSelectPassage,
  onHoveredHeatInfo,
}) => {
  const containerRef = useRef<HTMLDivElement | null>(null);
  const mapRef = useRef<L.Map | null>(null);
  const canvasRendererRef = useRef<L.Canvas | null>(null);
  const tileLayersRef = useRef<{
    dark: L.TileLayer;
    pdok: L.TileLayer;
    satellite: L.TileLayer;
  } | null>(null);
  const adjacentLayerRef = useRef<L.GeoJSON | null>(null);
  const boundaryLayerRef = useRef<L.GeoJSON | null>(null);
  const heatmapLayerRef = useRef<L.LayerGroup | null>(null);
  const hoverCellLayerRef = useRef<L.GeoJSON | null>(null);
  const heatTooltipRef = useRef<L.Tooltip | null>(null);
  const tracksLayerRef = useRef<L.LayerGroup | null>(null);
  const approachingTracksLayerRef = useRef<L.LayerGroup | null>(null);
  const aircraftMarkersRef = useRef<Map<string, L.Marker>>(new Map());
  const hoveredPassageIdRef = useRef<string | null>(null);

  const onSelectRef = useRef(onSelectPassage);
  onSelectRef.current = onSelectPassage;
  const onHoveredHeatInfoRef = useRef(onHoveredHeatInfo);
  onHoveredHeatInfoRef.current = onHoveredHeatInfo;
  const buildPopupHtmlRef = useRef(buildAircraftPopupHtml);
  buildPopupHtmlRef.current = buildAircraftPopupHtml;

  const heatmapStateRef = useRef({
    showHeatmap,
    heatmapData,
    cellLookup: heatmapCellLookup,
    boundary,
    lastHoverKey: null as string | null,
  });
  heatmapStateRef.current.showHeatmap = showHeatmap;
  heatmapStateRef.current.heatmapData = heatmapData;
  heatmapStateRef.current.cellLookup = heatmapCellLookup;
  heatmapStateRef.current.boundary = boundary;

  const liveInputsRef = useRef({
    passages,
    approachingPassages,
    selectedPassageId,
    showTracks,
    clockOffsetMs,
  });
  liveInputsRef.current = {
    passages,
    approachingPassages,
    selectedPassageId,
    showTracks,
    clockOffsetMs,
  };

  const applySnapshotToLeaflet = (snapshot: RadarGeoJsonSnapshot) => {
    const map = mapRef.current;
    const renderer = canvasRendererRef.current;
    const tracksGroup = tracksLayerRef.current;
    const appGroup = approachingTracksLayerRef.current;
    if (!map || !renderer || !tracksGroup || !appGroup) return;

    tracksGroup.clearLayers();
    for (const feat of snapshot.tracksGeoJson.features) {
      const coords = feat.geometry?.coordinates;
      if (!coords || coords.length < 2) continue;
      const altM = feat.properties?.alt_m;
      const isSelected = Number(feat.properties?.selected) === 1;
      const color =
        altM === null || altM === undefined || altM < 0
          ? '#94a3b8'
          : getAltitudeColor(altM, false);
      const line = L.polyline(
        coords.map((c: [number, number]) => [c[1], c[0]] as [number, number]),
        {
          renderer,
          color,
          weight: isSelected ? 4.2 : 2.4,
          opacity: isSelected ? 0.95 : 0.72,
          lineCap: 'round',
          lineJoin: 'round',
        }
      );
      const pid = feat.properties?.passage_id ? String(feat.properties.passage_id) : null;
      if (pid) {
        line.on('click', () => onSelectRef.current(pid));
      }
      line.addTo(tracksGroup);
    }

    appGroup.clearLayers();
    for (const feat of snapshot.approachingTracksGeoJson.features) {
      const coords = feat.geometry?.coordinates;
      if (!coords || coords.length < 2) continue;
      const altM = feat.properties?.alt_m;
      const isSelected = Number(feat.properties?.selected) === 1;
      const color =
        altM === null || altM === undefined || altM < 0
          ? '#94a3b8'
          : getAltitudeColor(altM, false);
      L.polyline(
        coords.map((c: [number, number]) => [c[1], c[0]] as [number, number]),
        {
          renderer,
          color,
          weight: isSelected ? 3.2 : 2.0,
          opacity: 0.65,
          dashArray: '4 4',
          lineCap: 'round',
          lineJoin: 'round',
          interactive: false,
        }
      ).addTo(appGroup);
    }

    const activeIds = new Set<string>();
    const markers = aircraftMarkersRef.current;

    for (const feat of snapshot.aircraftGeoJson.features) {
      const props = feat.properties || {};
      const pid = String(props.passage_id || props.icao24 || '');
      if (!pid) continue;
      activeIds.add(pid);

      const [lon, lat] = feat.geometry.coordinates as [number, number];
      const latLng: [number, number] = [lat, lon];
      const iconHtml = buildAircraftIconHtml(props);
      const popupHtml = buildPopupHtmlRef.current(props);

      let marker = markers.get(pid);
      if (!marker) {
        marker = L.marker(latLng, {
          icon: L.divIcon({
            className: 'radar-leaflet-aircraft-icon',
            html: iconHtml,
            iconSize: [44, 44],
            iconAnchor: [22, 22],
          }),
          zIndexOffset: Number(props.selected) === 1 ? 1000 : 500,
        });

        marker.bindTooltip(popupHtml, {
          direction: 'top',
          offset: [0, -14],
          opacity: 1,
          className: 'radar-leaflet-tooltip',
          sticky: false,
        });

        marker.on('click', (e) => {
          L.DomEvent.stopPropagation(e);
          onSelectRef.current(pid);
        });

        marker.on('mouseover', () => {
          hoveredPassageIdRef.current = pid;
          if (heatTooltipRef.current && map.hasLayer(heatTooltipRef.current)) {
            map.removeLayer(heatTooltipRef.current);
          }
        });

        marker.on('mouseout', () => {
          if (hoveredPassageIdRef.current === pid) {
            hoveredPassageIdRef.current = null;
          }
        });

        marker.addTo(map);
        markers.set(pid, marker);
      } else {
        marker.setLatLng(latLng);
        marker.setZIndexOffset(Number(props.selected) === 1 ? 1000 : 500);
        const el = marker.getElement();
        if (el) {
          el.innerHTML = iconHtml;
        }
        const tooltip = marker.getTooltip();
        if (tooltip) {
          tooltip.setContent(popupHtml);
        }
      }
    }

    for (const [pid, marker] of markers.entries()) {
      if (!activeIds.has(pid)) {
        marker.remove();
        markers.delete(pid);
        if (hoveredPassageIdRef.current === pid) {
          hoveredPassageIdRef.current = null;
        }
      }
    }
  };

  // Initialise Leaflet 2D fallback map
  useEffect(() => {
    if (!containerRef.current || mapRef.current) return;

    const renderer = L.canvas({ padding: 0.4 });
    canvasRendererRef.current = renderer;

    const map = L.map(containerRef.current, {
      center: [boundary.properties.centroid_lat, boundary.properties.centroid_lon],
      zoom: 11,
      zoomControl: false,
      attributionControl: false,
      preferCanvas: true,
    });

    L.control.zoom({ position: 'bottomright' }).addTo(map);

    // Strikt API-key-vrije Nederlandse overheidskaarten (PDOK / Kadaster) — GEEN carto.com
    const darkLayer = L.tileLayer(
      'https://service.pdok.nl/brt/achtergrondkaart/wmts/v2_0/grijs/EPSG:3857/{z}/{x}/{y}.png',
      {
        maxZoom: 19,
        className: 'radar-dark-tiles',
      }
    );
    const pdokLayer = L.tileLayer(
      'https://service.pdok.nl/brt/achtergrondkaart/wmts/v2_0/grijs/EPSG:3857/{z}/{x}/{y}.png',
      {
        maxZoom: 19,
        className: 'radar-pdok-dark-tiles',
      }
    );
    const satelliteLayer = L.tileLayer(
      'https://service.pdok.nl/hwh/luchtfotorgb/wmts/v1_0/Actueel_orthoHR/EPSG:3857/{z}/{x}/{y}.jpeg',
      {
        maxZoom: 19,
      }
    );

    tileLayersRef.current = {
      dark: darkLayer,
      pdok: pdokLayer,
      satellite: satelliteLayer,
    };

    darkLayer.addTo(map);

    adjacentLayerRef.current = L.geoJSON(
      (adjacentBoundaries || { type: 'FeatureCollection', features: [] }) as any,
      {
        interactive: false,
        style: {
          renderer,
          color: '#38bdf8',
          weight: 1.2,
          opacity: 0.28,
          dashArray: '4 4',
          fillColor: '#38bdf8',
          fillOpacity: 0.015,
        },
      }
    ).addTo(map);

    boundaryLayerRef.current = L.geoJSON(boundary as any, {
      interactive: false,
      style: {
        renderer,
        color: '#38bdf8',
        weight: 2.5,
        opacity: 0.9,
        fillColor: '#0ea5e9',
        fillOpacity: 0.06,
      },
    }).addTo(map);

    heatmapLayerRef.current = L.layerGroup().addTo(map);
    hoverCellLayerRef.current = L.geoJSON(
      { type: 'FeatureCollection', features: [] } as any,
      {
        interactive: false,
        style: {
          renderer,
          color: '#fbbf24',
          weight: 1.6,
          opacity: 0.9,
          fillColor: '#fbbf24',
          fillOpacity: 0.14,
        },
      }
    ).addTo(map);

    tracksLayerRef.current = L.layerGroup().addTo(map);
    approachingTracksLayerRef.current = L.layerGroup().addTo(map);

    const heatTooltip = L.tooltip({
      direction: 'top',
      offset: [0, -12],
      opacity: 1,
      className: 'radar-leaflet-tooltip',
      interactive: false,
    });
    heatTooltipRef.current = heatTooltip;

    map.fitBounds(
      [
        [bounds[0][1], bounds[0][0]],
        [bounds[1][1], bounds[1][0]],
      ],
      { padding: [48, 48], maxZoom: 12, animate: false }
    );

    map.on('mousemove', (e: L.LeafletMouseEvent) => {
      const hs = heatmapStateRef.current;
      if (!hs.showHeatmap || !hs.heatmapData || hoveredPassageIdRef.current) {
        if (map.hasLayer(heatTooltip)) map.removeLayer(heatTooltip);
        if (hs.lastHoverKey !== null) {
          hs.lastHoverKey = null;
          onHoveredHeatInfoRef.current(null);
          hoverCellLayerRef.current?.clearLayers();
        }
        return;
      }

      const { r, c, key } = latLonToHeatmapCell(e.latlng.lat, e.latlng.lng);
      const count = hs.cellLookup.get(key) ?? 0;

      let nearbyMaxCount = 0;
      if (count === 0) {
        for (let dr = -1; dr <= 1; dr++) {
          for (let dc = -1; dc <= 1; dc++) {
            if (dr === 0 && dc === 0) continue;
            const nCnt = hs.cellLookup.get(`${r + dr}:${c + dc}`) ?? 0;
            if (nCnt > nearbyMaxCount) nearbyMaxCount = nCnt;
          }
        }
      }

      const inGm1708 = isPointInsideBoundary(e.latlng.lng, e.latlng.lat, hs.boundary);
      if (count === 0 && nearbyMaxCount === 0 && !inGm1708) {
        if (map.hasLayer(heatTooltip)) map.removeLayer(heatTooltip);
        if (hs.lastHoverKey !== null) {
          hs.lastHoverKey = null;
          onHoveredHeatInfoRef.current(null);
          hoverCellLayerRef.current?.clearLayers();
        }
        return;
      }

      const total = hs.heatmapData.totalPassages;
      const pct = total > 0 ? ((count / total) * 100).toFixed(1) : '0.0';
      const movementLabel = count === 1 ? 'vliegbeweging' : 'vliegbewegingen';
      const countColor = count > 0 ? '#fbbf24' : '#9bb0a4';
      const nearbyNote =
        count === 0 && nearbyMaxCount > 0
          ? `<div style="font-size:10px;color:#38bdf8;margin-top:2px;">Direct naastgelegen vak: max ${nearbyMaxCount.toLocaleString('nl-NL')}×</div>`
          : '';

      heatTooltip
        .setLatLng(e.latlng)
        .setContent(
          `<div style="padding:7px 10px;font-family:'Inter',sans-serif;font-variant-numeric:tabular-nums;">
            <div style="font-family:'JetBrains Mono',monospace;font-weight:700;font-size:12px;color:${countColor};">
              ${count.toLocaleString('nl-NL')} ${movementLabel}
            </div>
            <div style="font-size:11px;color:#f5f6f4;margin-top:2px;">
              ${pct}% van ${total.toLocaleString('nl-NL')} vluchten (volledige historie)
            </div>
            ${nearbyNote}
            <div style="font-family:'JetBrains Mono',monospace;font-size:10px;color:#9bb0a4;margin-top:3px;">
              Plek (~400 × 400 m) · GM1708
            </div>
          </div>`
        );
      if (!map.hasLayer(heatTooltip)) {
        heatTooltip.addTo(map);
      }

      if (hs.lastHoverKey !== key) {
        hs.lastHoverKey = key;
        onHoveredHeatInfoRef.current({ key, count, nearbyMaxCount });
        hoverCellLayerRef.current?.clearLayers();
        hoverCellLayerRef.current?.addData(heatmapCellPolygonGeoJson(r, c) as any);
      }
    });

    map.on('mouseout', () => {
      if (map.hasLayer(heatTooltip)) map.removeLayer(heatTooltip);
      heatmapStateRef.current.lastHoverKey = null;
      onHoveredHeatInfoRef.current(null);
      hoverCellLayerRef.current?.clearLayers();
    });

    mapRef.current = map;

    return () => {
      aircraftMarkersRef.current.clear();
      map.remove();
      mapRef.current = null;
    };
  }, []);

  // Update basemap layer
  useEffect(() => {
    const map = mapRef.current;
    const layers = tileLayersRef.current;
    if (!map || !layers) return;

    (Object.keys(layers) as Array<'dark' | 'pdok' | 'satellite'>).forEach((key) => {
      const layer = layers[key];
      if (key === basemap) {
        if (!map.hasLayer(layer)) layer.addTo(map);
        layer.bringToBack();
      } else if (map.hasLayer(layer)) {
        map.removeLayer(layer);
      }
    });
  }, [basemap]);

  // Update boundaries
  useEffect(() => {
    if (boundaryLayerRef.current) {
      boundaryLayerRef.current.clearLayers();
      boundaryLayerRef.current.addData(boundary as any);
    }
    if (adjacentLayerRef.current && adjacentBoundaries) {
      adjacentLayerRef.current.clearLayers();
      adjacentLayerRef.current.addData(adjacentBoundaries as any);
    }
  }, [boundary, adjacentBoundaries]);

  // Recenter handler
  useEffect(() => {
    if (recenterNonce === 0 || !mapRef.current) return;
    mapRef.current.fitBounds(
      [
        [bounds[0][1], bounds[0][0]],
        [bounds[1][1], bounds[1][0]],
      ],
      { padding: [48, 48], maxZoom: 12, animate: true }
    );
  }, [recenterNonce, bounds]);

  // Update heatmap layer
  useEffect(() => {
    const group = heatmapLayerRef.current;
    const renderer = canvasRendererRef.current;
    if (!group || !renderer) return;

    group.clearLayers();
    if (!showHeatmap) {
      hoverCellLayerRef.current?.clearLayers();
      if (heatTooltipRef.current && mapRef.current?.hasLayer(heatTooltipRef.current)) {
        mapRef.current.removeLayer(heatTooltipRef.current);
      }
      return;
    }
    if (!heatmapData) return;

    const maxC = Math.max(1, heatmapData.maxCount);
    for (const cell of heatmapData.cells) {
      const weight = maxC === 1 ? 1 : 0.14 + 0.86 * (cell.count / maxC);
      const color = getHeatmapCellColor(weight);
      L.circleMarker([cell.lat, cell.lon], {
        renderer,
        radius: 6 + weight * 10,
        stroke: false,
        fillColor: color,
        fillOpacity: 0.28 + weight * 0.48,
        interactive: false,
      }).addTo(group);
    }
  }, [showHeatmap, heatmapData]);

  // History mode sync
  useEffect(() => {
    if (mode !== 'history' || !historySnapshot) return;
    applySnapshotToLeaflet(historySnapshot);
  }, [mode, historySnapshot]);

  // Live mode ~30 fps animation loop
  useEffect(() => {
    if (mode !== 'live') return;

    let rafId = 0;
    let prevRafTs = 0;
    let lastCommitTs = 0;

    const tick = (rafTs: number) => {
      if (!mapRef.current) return;

      if (lastCommitTs !== 0 && rafTs - lastCommitTs < 32) {
        rafId = requestAnimationFrame(tick);
        return;
      }

      const dtFrameSec = prevRafTs > 0 ? Math.min(0.15, (rafTs - prevRafTs) / 1000) : 0;
      prevRafTs = rafTs;
      lastCommitTs = rafTs;

      const inputs = liveInputsRef.current;
      const nowSyncedMs = Date.now() + inputs.clockOffsetMs;
      const snapshot = buildGeoJsonSnapshot(
        'live',
        nowSyncedMs,
        dtFrameSec,
        inputs.passages,
        inputs.approachingPassages,
        inputs.selectedPassageId,
        inputs.showTracks,
        nowSyncedMs
      );
      applySnapshotToLeaflet(snapshot);

      rafId = requestAnimationFrame(tick);
    };

    rafId = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(rafId);
  }, [mode, buildGeoJsonSnapshot]);

  return <div ref={containerRef} className="relative z-0 isolate w-full h-full" />;
};
