import { APIProvider, AdvancedMarker, Map as GoogleMap, Pin } from '@vis.gl/react-google-maps';
import { useState } from 'react';
import type { Coordinates, IncidentStatus, ServiceType } from '../api/schemas';
import { INCIDENT_STATUS_PRESENTATION } from './StatusBadge';

export interface MapIncidentMarker {
  readonly id: string;
  readonly position: Coordinates;
  readonly label: string;
  readonly status?: IncidentStatus;
}

export interface MapResponderMarker {
  readonly unitId: string;
  readonly serviceType?: ServiceType;
  readonly position: Coordinates;
  readonly status: string;
}

export interface IncidentMapProps {
  readonly center?: Coordinates;
  readonly zoom?: number;
  readonly incidents?: readonly MapIncidentMarker[];
  readonly responders?: readonly MapResponderMarker[];
  readonly selectedIncidentId?: string | null;
  readonly onSelectIncident?: (incidentId: string) => void;
  readonly height?: string;
}

const DEFAULT_CENTER: Coordinates = { lat: 37.7749, lng: -122.4194 };
const RESPONDER_PRESENTATION = {
  police: { label: 'Police', glyph: 'P', color: '#1d4ed8' },
  ambulance: { label: 'Ambulance', glyph: 'A', color: '#047857' },
  fire: { label: 'Firefighters', glyph: 'F', color: '#c2410c' },
} satisfies Record<ServiceType, { label: string; glyph: string; color: string }>;
const UNKNOWN_RESPONDER = { label: 'Responder', glyph: 'R', color: '#52525b' };

function resolveCenter(
  explicitCenter: Coordinates | undefined,
  incidents: readonly MapIncidentMarker[],
  responders: readonly MapResponderMarker[]
): Coordinates {
  if (explicitCenter) {
    return explicitCenter;
  }
  const firstIncident = incidents[0];
  if (firstIncident) {
    return firstIncident.position;
  }
  const firstResponder = responders[0];
  if (firstResponder) {
    return firstResponder.position;
  }
  return DEFAULT_CENTER;
}

export function IncidentMap({
  center,
  zoom = 13,
  incidents = [],
  responders = [],
  selectedIncidentId = null,
  onSelectIncident,
  height = '360px',
}: IncidentMapProps) {
  const [hasDraggedMap, setHasDraggedMap] = useState(false);
  const apiKey = import.meta.env.VITE_GOOGLE_MAPS_API_KEY;
  const mapId = import.meta.env.VITE_GOOGLE_MAPS_MAP_ID ?? 'ORBIT_TACTICAL_MAP';
  const resolvedCenter = resolveCenter(center, incidents, responders);

  if (!apiKey) {
    return (
      <div
        className="orbit-map-fallback"
        style={{ minHeight: height }}
        role="region"
        aria-label="Map fallback"
      >
        <div className="orbit-map-fallback-banner">
          <strong>Map Preview Unavailable:</strong> Set <code>VITE_GOOGLE_MAPS_API_KEY</code> to
          enable Google Maps Platform rendering.
        </div>
        <div className="orbit-map-fallback-coords">
          <div>
            Center: {resolvedCenter.lat.toFixed(5)}, {resolvedCenter.lng.toFixed(5)}
          </div>
          {incidents.length > 0 && (
            <ul className="orbit-map-fallback-list">
              {incidents.map((item) => (
                <li key={item.id}>
                  <button
                    type="button"
                    className={
                      item.id === selectedIncidentId
                        ? 'orbit-link-button orbit-link-button--active'
                        : 'orbit-link-button'
                    }
                    onClick={() => onSelectIncident?.(item.id)}
                  >
                    Incident {item.label}
                    {item.status && ` · ${INCIDENT_STATUS_PRESENTATION[item.status].label}`} (
                    {item.position.lat.toFixed(4)}, {item.position.lng.toFixed(4)})
                  </button>
                </li>
              ))}
            </ul>
          )}
          {responders.length > 0 && (
            <ul className="orbit-map-fallback-list">
              {responders.map((unit) => (
                <li key={unit.unitId}>
                  Unit {unit.unitId} [
                  {
                    (unit.serviceType
                      ? RESPONDER_PRESENTATION[unit.serviceType]
                      : UNKNOWN_RESPONDER
                    ).label
                  }
                  {' / '}
                  {unit.status}] ({unit.position.lat.toFixed(4)}, {unit.position.lng.toFixed(4)})
                </li>
              ))}
            </ul>
          )}
        </div>
      </div>
    );
  }

  return (
    <div className="orbit-map-container" style={{ height }}>
      <APIProvider apiKey={apiKey}>
        <GoogleMap
          defaultCenter={resolvedCenter}
          center={hasDraggedMap ? undefined : resolvedCenter}
          defaultZoom={zoom}
          mapId={mapId}
          gestureHandling="greedy"
          onDragstart={() => setHasDraggedMap(true)}
          disableDefaultUI={false}
        >
          {incidents.map((incident) => {
            const isSelected = incident.id === selectedIncidentId;
            const status = incident.status ? INCIDENT_STATUS_PRESENTATION[incident.status] : null;
            return (
              <AdvancedMarker
                key={incident.id}
                position={incident.position}
                title={status ? `${incident.label} · ${status.label}` : incident.label}
                anchorTop="-50%"
                zIndex={isSelected ? 3 : 1}
                onClick={onSelectIncident ? () => onSelectIncident(incident.id) : undefined}
              >
                <span
                  className="orbit-map-incident-dot"
                  data-selected={isSelected}
                  style={{ backgroundColor: status?.dotColor ?? '#dc2626' }}
                />
              </AdvancedMarker>
            );
          })}
          {responders.map((unit) => {
            const service = unit.serviceType
              ? RESPONDER_PRESENTATION[unit.serviceType]
              : UNKNOWN_RESPONDER;
            return (
              <AdvancedMarker
                key={unit.unitId}
                position={unit.position}
                title={`${service.label} · ${unit.unitId} · ${unit.status}`}
                zIndex={2}
              >
                <Pin
                  background={service.color}
                  borderColor="#ffffff"
                  glyphColor="#ffffff"
                  glyphText={service.glyph}
                />
              </AdvancedMarker>
            );
          })}
        </GoogleMap>
      </APIProvider>
    </div>
  );
}
