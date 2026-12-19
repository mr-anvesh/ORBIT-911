'use client';

import { useEffect, useRef, useState, useCallback, useId } from 'react';
import Script from 'next/script';

/*
 * Incident Map — Mappls (MapmyIndia) Web Maps SDK loaded via CDN.
 *
 * SDK URL: https://apis.mappls.com/advancedmaps/api/{key}/map_sdk?v=3.0&layer=vector
 *
 * After the CDN script loads, the global `window.mappls` object becomes available.
 * We poll for it, then create the map via `new window.mappls.Map(containerId, options)`.
 */

const SEVERITY_COLORS = {
  critical: '#e53e3e',
  high: '#dd6b20',
  medium: '#3182ce',
  low: '#317ace',
  resolved: '#38a169',
};

const DEFAULT_CENTER = [28.3643, 75.5872]; // BITS Pilani

function getMarkerColor(ticket) {
  if (ticket.status === 'resolved') return SEVERITY_COLORS.resolved;
  return SEVERITY_COLORS[ticket.ai_severity] || SEVERITY_COLORS.medium;
}

function createRingMarkerHtml({ accent = '#111111', size = 32, fill = '#ffffff', core = accent, outerOpacity = 1 }) {
  const radius = size / 2;
  const outerRadius = radius - 3;
  const innerRadius = radius - 6;
  const coreRadius = Math.max(4, Math.round(size * 0.12));

  return `<div style="display:flex;align-items:center;justify-content:center;width:${size}px;height:${size}px;"><svg xmlns="http://www.w3.org/2000/svg" width="${size}" height="${size}"><circle cx="${radius}" cy="${radius}" r="${outerRadius}" fill="${fill}" stroke="${accent}" stroke-width="2" opacity="${outerOpacity}"/><circle cx="${radius}" cy="${radius}" r="${innerRadius}" fill="#ffffff" stroke="${accent}" stroke-width="2"/><circle cx="${radius}" cy="${radius}" r="${coreRadius}" fill="${core}"/></svg></div>`;
}

function createDiamondMarkerHtml({ accent = '#111111', size = 34 }) {
  const half = size / 2;
  const inset = 6;
  return `<div style="display:flex;align-items:center;justify-content:center;width:${size}px;height:${size}px;"><svg xmlns="http://www.w3.org/2000/svg" width="${size}" height="${size}"><rect x="${inset}" y="${inset}" width="${size - inset * 2}" height="${size - inset * 2}" rx="6" fill="#ffffff" stroke="${accent}" stroke-width="2" transform="rotate(45 ${half} ${half})"/><circle cx="${half}" cy="${half}" r="4" fill="${accent}"/></svg></div>`;
}

function decodePolyline(encoded) {
  if (!encoded) return [];
  const points = [];
  let index = 0, lat = 0, lng = 0;
  while (index < encoded.length) {
    let b, shift = 0, result = 0;
    do { b = encoded.charCodeAt(index++) - 63; result |= (b & 0x1f) << shift; shift += 5; } while (b >= 0x20);
    lat += (result & 1) ? ~(result >> 1) : (result >> 1);
    shift = 0; result = 0;
    do { b = encoded.charCodeAt(index++) - 63; result |= (b & 0x1f) << shift; shift += 5; } while (b >= 0x20);
    lng += (result & 1) ? ~(result >> 1) : (result >> 1);
    points.push({ lat: lat / 1e5, lng: lng / 1e5 });
  }
  return points;
}

const MAPPLS_SDK_URL =
  'https://apis.mappls.com/advancedmaps/api/a8f1a25e019e84e9eaed6437369ea7b1/map_sdk?v=3.0&layer=vector';

export default function IncidentMap({
  tickets = [],
  responders = [],
  onTicketClick,
  height = '340px',
  singleTicket = null,
  routeGeometry = null,
  responderLocation = null,
  routeOverlays = [],
  routeSummaries = [],
  customMarkers = [],
}) {
  const mapRef = useRef(null);
  const markersRef = useRef([]);
  const polylinesRef = useRef([]);
  const infoWindowsRef = useRef([]);
  const [mapReady, setMapReady] = useState(false);
  const [sdkLoaded, setSdkLoaded] = useState(
    () => typeof window !== 'undefined' && !!(window.mappls || window.MapmyIndia)
  );
  const mapInstanceId = useId().replace(/:/g, '');
  const mapId = `mmap-${mapInstanceId}`;
  const initRef = useRef(false);

  // After CDN script fires onLoad, poll for the global object
  const tryInit = useCallback(() => {
    if (initRef.current || mapRef.current) return;

    // The CDN script exposes window.mappls (v3 vector) or window.MapmyIndia (legacy)
    const ns = window.mappls || window.MapmyIndia;
    if (!ns) return false;

    initRef.current = true;

    try {
      const map = new ns.Map(mapId, {
        center: DEFAULT_CENTER,
        zoom: 5,
        zoomControl: true,
        search: false,
        location: false,
      });

      mapRef.current = map;

      // The map may fire 'load' asynchronously
      if (typeof map.addListener === 'function') {
        map.addListener('load', () => setMapReady(true));
      }
      // Fallback — set ready after a short delay if 'load' never fires
      setTimeout(() => setMapReady(true), 1500);
    } catch (err) {
      console.error('[IncidentMap] Map init error:', err);
      initRef.current = false;
    }

    return true;
  }, [mapId]);

  // Poll once the script tag reports loaded
  useEffect(() => {
    if (!sdkLoaded) return;
    if (tryInit()) return;

    const id = setInterval(() => {
      if (tryInit()) clearInterval(id);
    }, 300);
    const timeout = setTimeout(() => clearInterval(id), 15000);
    return () => { clearInterval(id); clearTimeout(timeout); };
  }, [sdkLoaded, tryInit]);

  // Cleanup
  useEffect(() => {
    return () => {
      if (mapRef.current) {
        try { mapRef.current.remove(); } catch { /**/ }
        mapRef.current = null;
      }
      initRef.current = false;
    };
  }, []);

  // ── Draw markers / polylines whenever data or map changes ──
  useEffect(() => {
    if (!mapReady || !mapRef.current) return;
    const map = mapRef.current;
    const ns = window.mappls || window.MapmyIndia;
    if (!ns) return;

    // Clear previous
    markersRef.current.forEach(m => { try { m.remove ? m.remove() : m.setMap?.(null); } catch {} });
    markersRef.current = [];
    infoWindowsRef.current.forEach(w => { try { w.close?.(); } catch {} });
    infoWindowsRef.current = [];
    polylinesRef.current.forEach(p => { try { p.remove ? p.remove() : p.setMap?.(null); } catch {} });
    polylinesRef.current = [];

    const bounds = [];

    // 1 — Incident markers
    const list = singleTicket ? [singleTicket] : tickets;
    list.forEach(t => {
      const lat = parseFloat(t.caller_location?.lat);
      const lng = parseFloat(t.caller_location?.lng);
      if (isNaN(lat) || isNaN(lng)) return;

      try {
        const c = getMarkerColor(t);
        const icons = { police: '🚔', ambulance: '🚑', fire: '🚒', multiple: '🚨' };
        const emoji = icons[t.ai_classification] || '📞';

        const svg = `<div style="display:flex;align-items:center;justify-content:center;width:36px;height:36px;"><svg xmlns="http://www.w3.org/2000/svg" width="36" height="36"><circle cx="18" cy="18" r="14" fill="#fff" stroke="${c}" stroke-width="3"/><circle cx="18" cy="18" r="5" fill="${c}"/></svg></div>`;

        const marker = new ns.Marker({
          map, position: { lat, lng }, fitbounds: false, draggable: false,
          html: svg,
          width: 36, height: 36,
        });

        const iw = new ns.InfoWindow({
          content: `<div style="font-family:system-ui;padding:8px;min-width:180px">
            <div style="font-family:monospace;font-size:.6rem;color:#999;margin-bottom:4px">LOG::${(t.id || '').slice(0, 8).toUpperCase()}</div>
            <div style="font-weight:800;font-size:1rem;color:#111;margin-bottom:6px">${emoji} ${(t.ai_classification || 'UNKNOWN').toUpperCase()}</div>
            <div style="font-size:.75rem;color:#666;line-height:1.4;margin-bottom:6px">${t.ai_summary ? t.ai_summary.slice(0, 100) + '…' : '—'}</div>
            <div style="display:flex;justify-content:space-between"><span style="font-family:monospace;font-size:.65rem;font-weight:700;color:${c}">${(t.ai_severity || '').toUpperCase()}</span><span style="font-family:monospace;font-size:.6rem;color:#999">${(t.status || '').toUpperCase()}</span></div>
          </div>`,
          position: { lat, lng },
        });
        infoWindowsRef.current.push(iw);
        marker.addListener('click', () => {
          infoWindowsRef.current.forEach(w => { try { w.close(); } catch {} });
          iw.open(map, marker);
          onTicketClick?.(t);
        });

        markersRef.current.push(marker);
        bounds.push({ lat, lng });
      } catch (e) { console.error('Marker error:', e); }
    });

    // 2 — Responder markers
    const rList = responderLocation
      ? [{ location: responderLocation, unit_id: 'ASSIGNED', service_type: 'responder' }]
      : responders;

    rList.forEach(r => {
      const loc = r.location;
      const lat = parseFloat(loc?.lat);
      const lng = parseFloat(loc?.lng);
      if (!loc || isNaN(lat) || isNaN(lng)) return;
      try {
        const isLive = !!responderLocation;
        const svg = createRingMarkerHtml({
          accent: isLive ? '#3182ce' : '#111111',
          size: 32,
          fill: isLive ? '#3182ce' : '#ffffff',
          core: '#111111',
          outerOpacity: isLive ? 0.25 : 1,
        });

        const marker = new ns.Marker({
          map, position: { lat, lng }, fitbounds: false, draggable: false,
          html: svg,
          width: 32, height: 32,
        });

        const popupContent = `<div style="font-family:monospace;padding:6px;font-size:.7rem"><b>UNIT::${(r.unit_id || '?').toUpperCase()}</b><br/><span style="color:#999">${(r.service_type || '').toUpperCase()}</span></div>`;
        const iw = new ns.InfoWindow({
          content: popupContent,
          position: { lat, lng },
        });
        infoWindowsRef.current.push(iw);
        marker.addListener('click', () => {
          infoWindowsRef.current.forEach(w => { try { w.close(); } catch {} });
          iw.open(map, marker);
        });

        markersRef.current.push(marker);
        bounds.push({ lat, lng });
      } catch (e) { console.error('Responder marker error:', e); }
    });

    // 3 — Custom markers
    customMarkers.forEach(markerConfig => {
      const lat = parseFloat(markerConfig?.location?.lat);
      const lng = parseFloat(markerConfig?.location?.lng);
      if (isNaN(lat) || isNaN(lng)) return;

      try {
        const accent = markerConfig.accent || '#111111';
        const marker = new ns.Marker({
          map,
          position: { lat, lng },
          fitbounds: false,
          draggable: false,
          html: markerConfig.kind === 'diamond'
            ? createDiamondMarkerHtml({ accent, size: markerConfig.size || 34 })
            : createRingMarkerHtml({ accent, size: markerConfig.size || 32, core: accent }),
          width: markerConfig.size || 34,
          height: markerConfig.size || 34,
        });

        const iw = new ns.InfoWindow({
          content: `<div style="font-family:monospace;padding:8px;min-width:150px"><b>${(markerConfig.title || 'MARKER').toUpperCase()}</b><br/><span style="color:#666">${markerConfig.subtitle || ''}</span></div>`,
          position: { lat, lng },
        });
        infoWindowsRef.current.push(iw);
        marker.addListener('click', () => {
          infoWindowsRef.current.forEach(w => { try { w.close(); } catch {} });
          iw.open(map, marker);
        });

        markersRef.current.push(marker);
        bounds.push({ lat, lng });
      } catch (e) {
        console.error('Custom marker error:', e);
      }
    });

    // 4 — Route polylines
    const overlays = routeOverlays.length > 0
      ? routeOverlays
      : (routeGeometry ? [{ geometry: routeGeometry, color: '#e53e3e', weight: 4 }] : []);

    overlays.forEach(overlay => {
      try {
        const pts = decodePolyline(overlay.geometry);
        if (pts.length > 1) {
          const path = pts.map(p => ({ lat: p.lat, lng: p.lng }));
          const poly = new ns.Polyline({
            map,
            path,
            strokeColor: overlay.color || '#e53e3e',
            strokeOpacity: overlay.opacity ?? 0.85,
            strokeWeight: overlay.weight || 4,
            fitbounds: false,
          });
          polylinesRef.current.push(poly);
          path.forEach(p => bounds.push(p));
        }
      } catch (e) { console.error('Polyline error:', e); }
    });

    // 5 — Fit bounds
    if (bounds.length === 1) {
      try { map.setCenter(bounds[0]); map.setZoom(singleTicket ? 15 : 13); } catch {}
    } else if (bounds.length > 1) {
      try {
        const sw = { lat: Math.min(...bounds.map(b => b.lat)), lng: Math.min(...bounds.map(b => b.lng)) };
        const ne = { lat: Math.max(...bounds.map(b => b.lat)), lng: Math.max(...bounds.map(b => b.lng)) };
        map.fitBounds(new ns.LatLngBounds(sw, ne), { padding: 60 });
      } catch {
        try { map.setCenter(bounds[0]); map.setZoom(12); } catch {}
      }
    }
  }, [tickets, responders, singleTicket, mapReady, onTicketClick, routeGeometry, responderLocation, routeOverlays, customMarkers]);

  return (
    <div style={{ width: '100%', height, borderRadius: 'var(--r-lg)', overflow: 'hidden', border: '1px solid var(--border-default)', background: 'var(--surface)', position: 'relative' }}>
      {/* CDN script — fires onLoad when done */}
      <Script
        src={MAPPLS_SDK_URL}
        strategy="afterInteractive"
        onLoad={() => setSdkLoaded(true)}
        onError={(e) => console.error('Mappls CDN load error:', e)}
      />

      <div id={mapId} style={{ width: '100%', height: '100%' }} />

      {routeSummaries.length > 0 && (
        <div style={{ position: 'absolute', top: 12, left: 12, right: 12, display: 'grid', gap: 8, zIndex: 1000, pointerEvents: 'none' }}>
          {routeSummaries.map(summary => (
            <div key={summary.id || summary.label} style={{ background: 'rgba(255,255,255,0.94)', border: `1px solid ${summary.accent || 'var(--border-default)'}`, borderRadius: 'var(--r-md)', padding: '10px 12px', backdropFilter: 'blur(10px)', boxShadow: 'var(--sh-sm)' }}>
              <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 12 }}>
                <div>
                  <div style={{ fontFamily: 'DM Mono, monospace', fontSize: '.58rem', color: 'var(--ink-4)', marginBottom: 4 }}>
                    {summary.label}
                  </div>
                  <div style={{ fontSize: '.82rem', fontWeight: 700, color: 'var(--ink)' }}>
                    {summary.detail || 'Traffic-aware route'}
                  </div>
                </div>
                <div style={{ textAlign: 'right' }}>
                  <div style={{ fontFamily: 'DM Mono, monospace', fontSize: '.78rem', fontWeight: 700, color: summary.accent || 'var(--ink)' }}>
                    ETA {summary.etaText || '—'}
                  </div>
                  <div style={{ fontFamily: 'DM Mono, monospace', fontSize: '.68rem', color: 'var(--ink-4)' }}>
                    DIST {summary.distanceText || '—'}
                  </div>
                </div>
              </div>
            </div>
          ))}
        </div>
      )}

      {/* Branding */}
      <div style={{ position: 'absolute', bottom: 12, right: 12, background: 'rgba(255,255,255,.95)', border: '1px solid var(--border-default)', padding: '4px 10px', borderRadius: 'var(--r-sm)', fontFamily: 'DM Mono, monospace', fontSize: '.6rem', color: 'var(--ink-4)', pointerEvents: 'none', zIndex: 1000, backdropFilter: 'blur(8px)' }}>
        ORBIT × MAPPLS_GEOSPATIAL
      </div>

      {/* Loading overlay */}
      {!mapReady && (
        <div style={{ position: 'absolute', inset: 0, display: 'flex', flexDirection: 'column', gap: 12, alignItems: 'center', justifyContent: 'center', color: 'var(--ink-4)', fontFamily: 'DM Mono, monospace', fontSize: '.75rem', background: 'var(--surface)', zIndex: 999 }}>
          <div style={{ width: 24, height: 24, border: '2px solid var(--border-default)', borderTopColor: 'var(--ink)', borderRadius: '50%', animation: 'spin .8s linear infinite' }} />
          <span>[ INITIALIZING MAPPLS GEOSPATIAL ENGINE... ]</span>
        </div>
      )}

      <style>{`@keyframes spin { to { transform: rotate(360deg); } }`}</style>
    </div>
  );
}
