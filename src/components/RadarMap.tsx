import React, { useEffect, useMemo, useRef, useState } from 'react';
import {
  AdjacentBoundariesCollection,
  AllHistoryHeatmapResponse,
  FeedMode,
  IngestionHealth,
  MunicipalityBoundaryFeature,
  PassageWithTrack,
  PositionPoint,
  RadarMode,
} from '../types/radar';
import {
  estimateSpeedKnotsFromTrack,
  formatAltitudeLabel,
  formatTimeNL,
  getAltitudeColor,
  haversineMeters,
  interpolatePassageAtTime,
  isHelicopterPassage,
  knotsToKmh,
  normalizeSignedAngleDeg,
  projectPositionBySpeed,
  resolveTrackAtIndex,
  roundCoord6,
} from '../lib/geoUtils';
import { buildHeatmapFromTracks } from '../lib/heatmap';
import { getDemoHistoricalSlice } from '../lib/mockData';
import { Compass, Flame, Layers, Plane, Radio, History, ToggleRight, X } from 'lucide-react';
import { LeafletRadarCanvas } from './LeafletRadarCanvas';

function escapeHtml(input: unknown): string {
  return String(input ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function buildAircraftPopupHtml(props: any): string {
  const routeBadge = props.route_text
    ? `<div style="margin-top:4px;font-family:'JetBrains Mono',monospace;font-size:11px;color:#38bdf8;font-weight:700;">${escapeHtml(props.route_text)}</div>`
    : '';
  const mlatBadge =
    Number(props.is_mlat) === 1
      ? `<span style="margin-left:6px;padding:1px 4px;border-radius:3px;background:rgba(168,85,247,0.22);color:#d8b4fe;font-size:10px;font-weight:700;">MLAT</span>`
      : '';

  const approachBadge =
    Number(props.visual_only) === 1
      ? `<div style="margin-top:4px;padding:2px 6px;border-radius:3px;background:rgba(245,158,11,0.16);border:1px solid rgba(245,158,11,0.45);font-size:10px;color:#fbbf24;font-weight:700;">NADERT vanuit ${escapeHtml(props.neighbor_municipality || 'buurgemeente')}${props.eta_seconds ? ` (~${escapeHtml(props.eta_seconds)}s)` : ''} · Nog niet in meting</div>`
      : '';

  return `<div style="padding:8px 10px;font-family:'Inter',sans-serif;font-variant-numeric:tabular-nums;">
        <div style="display:flex;align-items:center;justify-content:space-between;gap:8px;">
          <span style="font-family:'JetBrains Mono',monospace;font-weight:700;color:#fbbf24;font-size:12px;">${escapeHtml(props.callsign)}</span>
          ${mlatBadge}
        </div>
        <div style="font-size:11px;color:#9bb0a4;margin-top:2px;">${escapeHtml(props.operator_text)}</div>
        ${approachBadge}
        <div style="font-family:'JetBrains Mono',monospace;font-size:11px;color:#f5f6f4;margin-top:5px;">
          ${escapeHtml(props.alt_text)}<br/>
          <span style="color:#9bb0a4;">Snelheid: ${escapeHtml(props.gs_text)}</span>
        </div>
        ${routeBadge}
      </div>`;
}

interface RadarMapProps {
  boundary: MunicipalityBoundaryFeature;
  adjacentBoundaries?: AdjacentBoundariesCollection;
  passages: PassageWithTrack[];
  approachingPassages?: PassageWithTrack[];
  mode: RadarMode;
  feedMode: FeedMode;
  playheadMs: number;
  clockOffsetMs?: number;
  selectedPassageId: string | null;
  onSelectPassage: (id: string | null) => void;
  health: IngestionHealth;
  historyVersion?: number;
  onSwitchToLive?: () => void;
  onSwitchToPreview?: () => void;
  onSwitchToHistory?: () => void;
}

interface LiveVisualTrackState {
  lastMeasuredT: number;
  offsetLat: number;
  offsetLon: number;
  offsetTrackDeg: number;
  prevRenderLat: number;
  prevRenderLon: number;
  prevRenderTrackDeg: number;
}

function computeBoundaryBounds(feature: MunicipalityBoundaryFeature): [[number, number], [number, number]] {
  let minLon = 180;
  let maxLon = -180;
  let minLat = 90;
  let maxLat = -90;
  for (const poly of feature.geometry.coordinates) {
    for (const ring of poly) {
      for (const pt of ring) {
        const lon = pt[0];
        const lat = pt[1];
        if (lon < minLon) minLon = lon;
        if (lon > maxLon) maxLon = lon;
        if (lat < minLat) minLat = lat;
        if (lat > maxLat) maxLat = lat;
      }
    }
  }
  if (minLon > maxLon) {
    return [
      [5.84, 52.66],
      [6.28, 52.86],
    ];
  }
  return [
    [minLon, minLat],
    [maxLon, maxLat],
  ];
}

export const RadarMap: React.FC<RadarMapProps> = ({
  boundary,
  adjacentBoundaries,
  passages,
  approachingPassages = [],
  mode,
  feedMode,
  playheadMs,
  clockOffsetMs = 0,
  selectedPassageId,
  onSelectPassage,
  health,
  historyVersion = 0,
  onSwitchToLive,
  onSwitchToPreview,
  onSwitchToHistory,
}) => {
  const [recenterNonce, setRecenterNonce] = useState(0);
  const [showTracks, setShowTracks] = useState(true);
  const [showHeatmap, setShowHeatmap] = useState(false);
  const [emptyCardDismissed, setEmptyCardDismissed] = useState(false);
  const [heatmapData, setHeatmapData] = useState<AllHistoryHeatmapResponse | null>(null);
  const [heatmapLoading, setHeatmapLoading] = useState(false);
  const [hoveredHeatInfo, setHoveredHeatInfo] = useState<{
    key: string;
    count: number;
    nearbyMaxCount: number;
  } | null>(null);
  const [basemap, setBasemap] = useState<'dark' | 'pdok' | 'satellite'>('dark');

  const boundaryBounds = useMemo(() => computeBoundaryBounds(boundary), [boundary]);

  const heatmapCellLookup = useMemo(() => {
    const map = new Map<string, number>();
    if (!heatmapData) return map;
    for (const cell of heatmapData.cells) {
      map.set(`${cell.r}:${cell.c}`, cell.count);
    }
    return map;
  }, [heatmapData]);

  // Factual speed-driven smooth state per ICAO24 (persists seamlessly across neighbor -> GM1708 boundary)
  const smoothStateRef = useRef<Map<string, LiveVisualTrackState>>(new Map());

  // Wis live smooth-state zodra gebruiker naar historie schakelt
  useEffect(() => {
    if (mode === 'history') {
      smoothStateRef.current.clear();
    }
  }, [mode]);

  // Helper om GeoJSON collecties te bouwen (in live modus met feitelijke snelheidsprojectie + zachte blending)
  const buildGeoJsonSnapshot = useMemo(
    () =>
      (
        targetMode: RadarMode,
        nowSyncedMs: number,
        dtFrameSec: number,
        currentPassages: PassageWithTrack[],
        currentApproaching: PassageWithTrack[],
        currentSelectedId: string | null,
        tracksEnabled: boolean,
        currentPlayheadMs: number
      ) => {
        const trackFeatures: any[] = [];
        const approachTrackFeatures: any[] = [];
        const aircraftFeatures: any[] = [];
        const seenLiveKeys = new Set<string>();

        const combined =
          targetMode === 'live'
            ? [...currentPassages, ...currentApproaching]
            : currentPassages;

        for (const item of combined) {
          const { passage, positions } = item;
          if (!positions || positions.length === 0) continue;

          const isApproaching = Boolean(passage.visual_only);
          const isSelected = passage.id === currentSelectedId;
          let currentPt: PositionPoint | null = null;
          let resolvedTrack = 0;
          let trailToRender: PositionPoint[] = [];

          if (targetMode === 'live') {
            const lastIdx = positions.length - 1;
            const lastPt = positions[lastIdx];
            const factualTrack = resolveTrackAtIndex(positions, lastIdx);
            const effectiveGs = lastPt.gs ?? estimateSpeedKnotsFromTrack(positions);
            const elapsedSec = Math.max(0, Math.min(15, (nowSyncedMs - lastPt.t) / 1000));

            const projected = projectPositionBySpeed(
              lastPt.lat,
              lastPt.lon,
              factualTrack,
              effectiveGs,
              elapsedSec,
              lastPt.on_ground
            );

            const smoothKey = passage.icao24.toLowerCase();
            seenLiveKeys.add(smoothKey);
            let st = smoothStateRef.current.get(smoothKey);

            if (!st) {
              st = {
                lastMeasuredT: lastPt.t,
                offsetLat: 0,
                offsetLon: 0,
                offsetTrackDeg: 0,
                prevRenderLat: projected.lat,
                prevRenderLon: projected.lon,
                prevRenderTrackDeg: factualTrack,
              };
              smoothStateRef.current.set(smoothKey, st);
            } else {
              if (lastPt.t !== st.lastMeasuredT) {
                const gapMeters = haversineMeters(
                  st.prevRenderLat,
                  st.prevRenderLon,
                  projected.lat,
                  projected.lon
                );
                if (gapMeters <= 4500) {
                  st.offsetLat = st.prevRenderLat - projected.lat;
                  st.offsetLon = st.prevRenderLon - projected.lon;
                  st.offsetTrackDeg = normalizeSignedAngleDeg(
                    st.prevRenderTrackDeg - factualTrack
                  );
                } else {
                  st.offsetLat = 0;
                  st.offsetLon = 0;
                  st.offsetTrackDeg = 0;
                }
                st.lastMeasuredT = lastPt.t;
              }

              if (dtFrameSec > 0) {
                // Smooth ~1.2s ease-out correctie bij koers-/snelheidswijziging
                const decay = Math.exp(-dtFrameSec / 0.42);
                st.offsetLat *= decay;
                st.offsetLon *= decay;
                st.offsetTrackDeg *= decay;
              }
            }

            const renderLat = roundCoord6(projected.lat + st.offsetLat);
            const renderLon = roundCoord6(projected.lon + st.offsetLon);
            const renderTrack =
              ((factualTrack + st.offsetTrackDeg) % 360 + 360) % 360;

            st.prevRenderLat = renderLat;
            st.prevRenderLon = renderLon;
            st.prevRenderTrackDeg = renderTrack;

            currentPt = {
              ...lastPt,
              lat: renderLat,
              lon: renderLon,
            };
            resolvedTrack = renderTrack;

            const tipDist = haversineMeters(lastPt.lat, lastPt.lon, renderLat, renderLon);
            trailToRender =
              tipDist > 3
                ? [
                    ...positions,
                    {
                      ...lastPt,
                      t: nowSyncedMs,
                      lat: renderLat,
                      lon: renderLon,
                    },
                  ]
                : positions;
          } else {
            const interp = interpolatePassageAtTime(positions, currentPlayheadMs);
            if (!interp) continue;
            currentPt = interp.point;
            resolvedTrack = interp.resolvedTrack;
            trailToRender = interp.trailPositions;
          }

          if (tracksEnabled && trailToRender.length >= 2) {
            const targetArr = isApproaching ? approachTrackFeatures : trackFeatures;
            for (let i = 0; i < trailToRender.length - 1; i++) {
              const pA = trailToRender[i];
              const pB = trailToRender[i + 1];
              const avgAlt =
                pA.alt_m !== null && pB.alt_m !== null
                  ? Math.round((pA.alt_m + pB.alt_m) / 2)
                  : pA.alt_m ?? pB.alt_m ?? null;

              targetArr.push({
                type: 'Feature',
                properties: {
                  passage_id: passage.id,
                  alt_m: pB.on_ground ? -1 : avgAlt,
                  selected: isSelected ? 1 : 0,
                },
                geometry: {
                  type: 'LineString',
                  coordinates: [
                    [roundCoord6(pA.lon), roundCoord6(pA.lat)],
                    [roundCoord6(pB.lon), roundCoord6(pB.lat)],
                  ],
                },
              });
            }
          }

          const displayName =
            passage.callsign || passage.registration || passage.icao24.toUpperCase();
          const altText = currentPt.on_ground
            ? 'GROND'
            : currentPt.alt_m !== null
            ? `${currentPt.alt_m.toLocaleString('nl-NL')}m`
            : '—';
          const labelLine = isApproaching
            ? `${displayName}\nNADERT · ${altText}`
            : `${displayName}\n${altText}`;
          const color = getAltitudeColor(currentPt.alt_m, currentPt.on_ground);
          const isHeli = isHelicopterPassage(passage);

          aircraftFeatures.push({
            type: 'Feature',
            properties: {
              passage_id: passage.id,
              icao24: passage.icao24,
              callsign: displayName,
              label: labelLine,
              icon_name: isHeli ? 'icon-heli' : 'icon-plane',
              icon_color: isSelected ? '#fbbf24' : color,
              resolved_track: resolvedTrack,
              selected: isSelected ? 1 : 0,
              visual_only: isApproaching ? 1 : 0,
              neighbor_municipality: passage.neighbor_municipality || '',
              eta_seconds: passage.eta_seconds ?? null,
              alt_text: formatAltitudeLabel(currentPt.alt_ft, currentPt.alt_m, currentPt.on_ground),
              gs_text:
                currentPt.gs !== null
                  ? `${Math.round(currentPt.gs)} kts (${knotsToKmh(currentPt.gs)} km/u)`
                  : 'Onbekend',
              operator_text: passage.operator_name || passage.model_name || 'Onbekende operator',
              route_text:
                passage.dep_iata && passage.arr_iata
                  ? `${passage.dep_iata} → ${passage.arr_iata}`
                  : passage.dep_icao && passage.arr_icao
                  ? `${passage.dep_icao} → ${passage.arr_icao}`
                  : null,
              is_mlat: currentPt.src === 'mlat' || passage.has_mlat_positions ? 1 : 0,
            },
            geometry: {
              type: 'Point',
              coordinates: [roundCoord6(currentPt.lon), roundCoord6(currentPt.lat)],
            },
          });
        }

        if (targetMode === 'live') {
          for (const key of smoothStateRef.current.keys()) {
            if (!seenLiveKeys.has(key)) {
              smoothStateRef.current.delete(key);
            }
          }
        }

        return {
          tracksGeoJson: { type: 'FeatureCollection', features: trackFeatures },
          approachingTracksGeoJson: {
            type: 'FeatureCollection',
            features: approachTrackFeatures,
          },
          aircraftGeoJson: { type: 'FeatureCollection', features: aircraftFeatures },
        };
      },
    []
  );

  // In History-modus wordt de snapshot direct bepaald door playheadMs; in Live-modus telt het aantal actieve tracks
  const historySnapshot = useMemo(() => {
    if (mode === 'live') return null;
    return buildGeoJsonSnapshot(
      'history',
      playheadMs,
      0,
      passages,
      [],
      selectedPassageId,
      showTracks,
      playheadMs
    );
  }, [mode, passages, playheadMs, selectedPassageId, showTracks, buildGeoJsonSnapshot]);

  const visibleCount = useMemo(() => {
    if (mode === 'live') {
      return [...passages, ...approachingPassages].filter(
        (item) => item.positions && item.positions.length > 0
      ).length;
    }
    return historySnapshot?.aircraftGeoJson.features.length ?? 0;
  }, [mode, passages, approachingPassages, historySnapshot]);

  // Laad volledige-historie heatmap data wanneer de kaartlaag geactiveerd wordt
  useEffect(() => {
    if (!showHeatmap) {
      setHoveredHeatInfo(null);
      return;
    }

    let cancelled = false;
    const loadHeatmap = async () => {
      if (feedMode === 'demo') {
        const now = Date.now();
        const slice = getDemoHistoricalSlice(
          new Date(now - 35 * 86_400_000).toISOString(),
          new Date(now).toISOString(),
          {
            minAltM: 0,
            maxAltM: 20000,
            includeUnknownAlt: true,
            categories: ['commercial', 'general_aviation', 'hems_police_sar', 'military', 'unknown'],
            searchQuery: '',
          }
        );
        if (!cancelled) {
          setHeatmapData(
            buildHeatmapFromTracks(
              slice.passages.map((p) => ({
                id: p.passage.id,
                positions: p.positions,
              })),
              slice.passages.length
            )
          );
        }
        return;
      }

      setHeatmapLoading(true);
      try {
        const res = await fetch('/api/radar/heatmap');
        if (res.ok) {
          const data: AllHistoryHeatmapResponse = await res.json();
          if (!cancelled) setHeatmapData(data);
        }
      } catch {
        // Negeer tijdelijke netwerkfout
      } finally {
        if (!cancelled) setHeatmapLoading(false);
      }
    };

    loadHeatmap();
    const timer = feedMode === 'live' ? setInterval(loadHeatmap, 30_000) : null;
    return () => {
      cancelled = true;
      if (timer) clearInterval(timer);
    };
  }, [showHeatmap, feedMode, historyVersion]);

  useEffect(() => {
    setEmptyCardDismissed(false);
  }, [mode]);

  const handleRecenter = () => {
    setRecenterNonce((n) => n + 1);
  };

  return (
    <div className="relative w-full h-full bg-[var(--bg-main)] overflow-hidden">
      <LeafletRadarCanvas
        boundary={boundary}
        adjacentBoundaries={adjacentBoundaries}
        bounds={boundaryBounds}
        mode={mode}
        basemap={basemap}
        showTracks={showTracks}
        showHeatmap={showHeatmap}
        heatmapData={heatmapData}
        heatmapCellLookup={heatmapCellLookup}
        historySnapshot={historySnapshot}
        passages={passages}
        approachingPassages={approachingPassages}
        selectedPassageId={selectedPassageId}
        clockOffsetMs={clockOffsetMs}
        recenterNonce={recenterNonce}
        buildGeoJsonSnapshot={buildGeoJsonSnapshot}
        buildAircraftPopupHtml={buildAircraftPopupHtml}
        onSelectPassage={onSelectPassage}
        onHoveredHeatInfo={setHoveredHeatInfo}
      />

      {/* Kaartacties rechtsboven */}
      <div className="absolute top-3 right-3 z-20 flex flex-col items-end gap-1.5">
        <div className="flex items-center rounded-[4px] bg-[var(--bg-card)]/95 border border-[var(--border-subtle)] p-0.5 shadow-lg text-[10px] font-semibold">
          {(
            [
              { id: 'dark', label: 'Donker' },
              { id: 'pdok', label: 'PDOK' },
              { id: 'satellite', label: 'Satelliet' },
            ] as const
          ).map((item) => (
            <button
              key={item.id}
              type="button"
              onClick={() => setBasemap(item.id)}
              className={`px-2 py-1 rounded-[3px] cursor-pointer transition-colors ${
                basemap === item.id
                  ? 'bg-[var(--accent-gold)] text-[#060e0a] font-bold'
                  : 'text-[var(--text-muted)] hover:text-[var(--text-main)]'
              }`}
            >
              {item.label}
            </button>
          ))}
        </div>

        <button
          type="button"
          onClick={handleRecenter}
          className="px-2.5 py-1.5 rounded-[4px] bg-[var(--bg-card)]/95 hover:bg-[var(--bg-card-hover)] border border-[var(--border-subtle)] hover:border-[var(--border-focus)] text-[var(--text-main)] text-[11px] font-semibold shadow-lg flex items-center gap-1.5 cursor-pointer transition-colors"
          title="Centreer kaart op Gemeente Steenwijkerland (GM1708)"
        >
          <Compass className="w-3.5 h-3.5 text-[var(--status-blue)]" />
          <span>Centreer GM1708</span>
        </button>

        <button
          type="button"
          onClick={() => setShowTracks((v) => !v)}
          className={`px-2.5 py-1.5 rounded-[4px] border text-[11px] font-semibold shadow-lg flex items-center gap-1.5 cursor-pointer transition-colors ${
            showTracks
              ? 'bg-[var(--bg-elevated)]/95 text-[var(--accent-gold-bright)] border-[var(--border-focus)]'
              : 'bg-[var(--bg-card)]/95 text-[var(--text-muted)] border-[var(--border-subtle)] hover:text-[var(--text-main)]'
          }`}
          title="Toon of verberg gevlogen hoogte-tracks"
        >
          <Layers className="w-3.5 h-3.5" />
          <span>Vliegsporen {showTracks ? 'Aan' : 'Uit'}</span>
        </button>

        <button
          type="button"
          onClick={() => setShowHeatmap((v) => !v)}
          className={`px-2.5 py-1.5 rounded-[4px] border text-[11px] font-semibold shadow-lg flex items-center gap-1.5 cursor-pointer transition-colors ${
            showHeatmap
              ? 'bg-[var(--bg-elevated)]/95 text-[var(--accent-gold-bright)] border-[var(--accent-gold)]'
              : 'bg-[var(--bg-card)]/95 text-[var(--text-muted)] border-[var(--border-subtle)] hover:text-[var(--text-main)]'
          }`}
          title="Toon of verberg heatmap van alle historische vliegsporen (standaard uit)"
        >
          <Flame className={`w-3.5 h-3.5 ${showHeatmap ? 'text-[var(--accent-gold)]' : ''}`} />
          <span>Heatmap {showHeatmap ? 'Aan' : 'Uit'}</span>
        </button>
      </div>

      {/* Hoogte-kleurlegenda & Heatmap legenda linksonder */}
      <div className="hidden sm:flex flex-col gap-1.5 absolute bottom-3 left-3 z-20 p-2.5 rounded-[5px] bg-[var(--bg-card)]/95 border border-[var(--border-subtle)] shadow-xl text-[11px] tabular-nums backdrop-blur-xs">
        <div className="text-[10px] font-bold uppercase tracking-wider text-[var(--text-muted)] flex items-center justify-between gap-4">
          <span>Vlieghoogte (baro/geom)</span>
          <span className="font-mono text-[var(--status-blue)]">GM1708</span>
        </div>
        <div className="grid grid-cols-2 gap-x-3 gap-y-1">
          <div className="flex items-center gap-1.5">
            <span className="w-2.5 h-2.5 rounded-xs bg-[#f59e0b]" />
            <span className="text-[var(--text-main)]">0 – 1.000 m</span>
          </div>
          <div className="flex items-center gap-1.5">
            <span className="w-2.5 h-2.5 rounded-xs bg-[#10b981]" />
            <span className="text-[var(--text-main)]">1.000 – 5.000 m</span>
          </div>
          <div className="flex items-center gap-1.5">
            <span className="w-2.5 h-2.5 rounded-xs bg-[#38bdf8]" />
            <span className="text-[var(--text-main)]">&gt; 5.000 m (kruis)</span>
          </div>
          <div className="flex items-center gap-1.5">
            <span className="w-2.5 h-2.5 rounded-xs bg-[#94a3b8]" />
            <span className="text-[var(--text-muted)]">Grond / Onbekend</span>
          </div>
        </div>

        {showHeatmap && (
          <div className="mt-1 pt-2 border-t border-[var(--border-subtle)] space-y-1.5">
            <div className="text-[10px] font-bold uppercase tracking-wider text-[var(--accent-gold-bright)] flex items-center justify-between gap-3">
              <span className="flex items-center gap-1">
                <Flame className="w-3 h-3 text-[var(--accent-gold)]" />
                <span>Heatmap · Volledige historie</span>
              </span>
              {heatmapData && (
                <span className="font-mono text-[var(--text-dim)]">
                  {heatmapData.totalPassages.toLocaleString('nl-NL')} vluchten
                </span>
              )}
            </div>
            <div className="flex items-center gap-2">
              <span className="text-[10px] font-mono text-[var(--text-dim)]">1×</span>
              <div
                className="h-2 flex-1 rounded-[2px] border border-[var(--border-subtle)]"
                style={{
                  background:
                    'linear-gradient(90deg, rgba(56,189,248,0.65) 0%, #10b981 35%, #f59e0b 65%, #ef4444 100%)',
                }}
              />
              <span className="text-[10px] font-mono text-[var(--accent-gold-bright)]">
                {heatmapData && heatmapData.maxCount > 0
                  ? `${heatmapData.maxCount.toLocaleString('nl-NL')}×`
                  : 'Max'}
              </span>
            </div>
            <div className="text-[10px] font-mono text-[var(--text-muted)] flex items-center justify-between gap-2">
              {heatmapLoading && !heatmapData ? (
                <span>Heatmap berekenen...</span>
              ) : hoveredHeatInfo ? (
                <>
                  <span>Hover (400×400 m):</span>
                  <strong className="text-[var(--accent-gold-bright)]">
                    {hoveredHeatInfo.count.toLocaleString('nl-NL')}{' '}
                    {hoveredHeatInfo.count === 1 ? 'vliegbeweging' : 'vliegbewegingen'}
                  </strong>
                </>
              ) : (
                <span>Hover over kaart voor exact aantal</span>
              )}
            </div>
          </div>
        )}
      </div>

      {/* Linksboven op de kaart: snelle 'Terug naar Live' knop (alleen in historie-modus) + weggeklikte statuspil */}
      {((mode === 'history' && onSwitchToLive) || (visibleCount === 0 && emptyCardDismissed)) && (
        <div className="absolute top-3 left-3 z-20 flex flex-wrap items-center gap-2 max-w-[calc(100%-150px)]">
          {mode === 'history' && onSwitchToLive && (
            <button
              type="button"
              onClick={onSwitchToLive}
              className="px-3 py-1.5 rounded-[5px] bg-[var(--bg-card)]/95 hover:bg-[var(--bg-elevated)] border border-[var(--status-emerald)]/75 hover:border-[var(--status-emerald)] text-[var(--text-main)] text-xs font-bold shadow-xl backdrop-blur-xs flex items-center gap-2 cursor-pointer transition-colors"
              title="Keer direct terug naar de live situatie (alle gelogde historie blijft behouden)"
            >
              <span className="w-2 h-2 rounded-full bg-[var(--status-emerald)] animate-pulse shrink-0" />
              <Radio className="w-3.5 h-3.5 text-[var(--status-emerald)] shrink-0" />
              <span>Terug naar Live</span>
            </button>
          )}

          {visibleCount === 0 && emptyCardDismissed && (
            <button
              type="button"
              onClick={() => setEmptyCardDismissed(false)}
              className="px-2.5 py-1.5 rounded-[4px] bg-[var(--bg-card)]/95 hover:bg-[var(--bg-card-hover)] border border-[var(--border-subtle)] hover:border-[var(--border-focus)] text-[11px] font-mono text-[var(--text-muted)] hover:text-[var(--text-main)] shadow-lg flex items-center gap-1.5 cursor-pointer transition-colors"
              title="Toon radarstatus-melding opnieuw"
            >
              <span className="w-2 h-2 rounded-full bg-[var(--status-emerald)] animate-pulse" />
              <span>
                {mode === 'live'
                  ? 'Op dit live moment geen vlucht in GM1708 · wacht op verkeer (10s)'
                  : 'Geen vlucht op dit tijdstip'}
              </span>
            </button>
          )}
        </div>
      )}

      {/* Wegklikbare Lege Radar Statuskaart */}
      {visibleCount === 0 && !emptyCardDismissed && (
        <div className="pointer-events-none absolute inset-0 z-10 flex items-center justify-center p-4">
          <div className="pointer-events-auto relative max-w-md w-full bg-[var(--bg-card)]/95 border border-[var(--border-subtle)] rounded-[6px] shadow-2xl p-5 backdrop-blur-sm tabular-nums">
            <button
              type="button"
              onClick={() => setEmptyCardDismissed(true)}
              aria-label="Melding sluiten"
              title="Melding wegklikken"
              className="absolute top-3 right-3 p-1 rounded-[4px] bg-[var(--bg-main)] hover:bg-[var(--bg-card-hover)] border border-[var(--border-subtle)] text-[var(--text-muted)] hover:text-[var(--text-main)] cursor-pointer transition-colors"
            >
              <X className="w-3.5 h-3.5" />
            </button>

            <div className="flex items-start gap-3 pr-6">
              <div className="w-9 h-9 rounded-[4px] bg-[var(--bg-elevated)] border border-[var(--border-focus)] flex items-center justify-center shrink-0">
                <Plane className="w-4.5 h-4.5 text-[var(--accent-gold)]" />
              </div>
              <div className="min-w-0 flex-1">
                <h3 className="text-sm font-bold text-[var(--text-main)] tracking-tight">
                  {mode === 'live'
                    ? 'Op dit live moment geen vliegtuigen boven Steenwijkerland'
                    : 'Geen toestellen op dit exacte tijdstip in de selectie'}
                </h3>
                <p className="text-xs text-[var(--text-muted)] mt-1 leading-relaxed">
                  {mode === 'live'
                    ? 'De live radar werkt gewoon door en ververst automatisch elke 10 seconden. Er vliegt alleen op dit precieze moment toevallig geen toestel binnen de gemeentegrens — wacht even af tot een vliegtuig nadert, of bekijk eerder gelogde vluchten in Historie terugkijken.'
                    : passages.length > 0
                    ? `Alleen op dit gekozen tijdstip is er niets te zien; in dit tijdvak zijn wél ${passages.length.toLocaleString('nl-NL')} gelogde vluchten aanwezig. Druk op Afspelen, verschuif de tijdbalk of schakel terug naar Live Radar.`
                    : 'Alleen voor dit tijdvak/filter zijn nu geen vluchten zichtbaar (alles wat eerder is gelogd blijft bewaard). Kies een breder tijdvak (Dag / Week), verruim de filters of schakel naar Live Radar en wacht tot er een toestel passeert.'}
                </p>

                <div className="mt-3 p-2.5 rounded-[4px] bg-[var(--bg-main)] border border-[var(--border-subtle)] grid grid-cols-2 gap-2 text-[11px] font-mono">
                  <div>
                    <div className="text-[var(--text-dim)]">Actieve feed</div>
                    <div className="text-[var(--text-main)] font-semibold flex items-center gap-1">
                      <Radio className="w-3 h-3 text-[var(--status-emerald)]" />
                      <span>{health.active_feed_source}</span>
                    </div>
                  </div>
                  <div>
                    <div className="text-[var(--text-dim)]">Laatste succes-poll</div>
                    <div className="text-[var(--text-main)] font-semibold">
                      {formatTimeNL(health.last_success_at, true)}
                    </div>
                  </div>
                  <div>
                    <div className="text-[var(--text-dim)]">In 25 NM radius</div>
                    <div className="text-[var(--status-blue)] font-bold">
                      {health.aircraft_in_radius} toestellen
                    </div>
                  </div>
                  <div>
                    <div className="text-[var(--text-dim)]">Binnen GM1708</div>
                    <div className="text-[var(--accent-gold-bright)] font-bold">
                      {health.aircraft_in_gm1708} toestellen
                    </div>
                  </div>
                </div>

                {health.last_error && feedMode === 'live' && (
                  <p className="mt-2 text-[11px] text-[var(--status-crimson)] font-mono">
                    Melding: {health.last_error}
                  </p>
                )}

                <div className="mt-3.5 flex flex-wrap items-center gap-2">
                  {mode === 'live' && onSwitchToHistory && (
                    <button
                      type="button"
                      onClick={onSwitchToHistory}
                      className="px-3 py-1.5 rounded-[4px] bg-[var(--bg-elevated)] hover:bg-[var(--bg-card-hover)] border border-[var(--border-focus)] text-[var(--text-main)] text-xs font-semibold flex items-center gap-1.5 cursor-pointer transition-colors"
                    >
                      <History className="w-3.5 h-3.5 text-[var(--status-blue)]" />
                      <span>Historie terugkijken</span>
                    </button>
                  )}
                  {mode === 'history' && onSwitchToLive && (
                    <button
                      type="button"
                      onClick={onSwitchToLive}
                      className="px-3 py-1.5 rounded-[4px] bg-[var(--bg-elevated)] hover:bg-[var(--bg-card-hover)] border border-[var(--border-focus)] text-[var(--text-main)] text-xs font-semibold flex items-center gap-1.5 cursor-pointer transition-colors"
                    >
                      <Radio className="w-3.5 h-3.5 text-[var(--status-emerald)]" />
                      <span>Terug naar Live Radar</span>
                    </button>
                  )}
                  {feedMode === 'live' && onSwitchToPreview && (
                    <button
                      type="button"
                      onClick={onSwitchToPreview}
                      className="px-3 py-1.5 rounded-[4px] bg-[var(--accent-gold)] hover:bg-[var(--accent-gold-bright)] text-[#060e0a] text-xs font-bold flex items-center gap-1.5 cursor-pointer transition-colors"
                    >
                      <ToggleRight className="w-3.5 h-3.5" />
                      <span>Open Preview-modus</span>
                    </button>
                  )}
                  <button
                    type="button"
                    onClick={() => setEmptyCardDismissed(true)}
                    className="px-2.5 py-1.5 rounded-[4px] bg-[var(--bg-main)] hover:bg-[var(--bg-card-hover)] border border-[var(--border-subtle)] text-[var(--text-muted)] hover:text-[var(--text-main)] text-xs font-semibold cursor-pointer transition-colors"
                  >
                    Sluiten
                  </button>
                </div>
              </div>
            </div>
          </div>
        </div>
      )}
    </div>
  );
};
