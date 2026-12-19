import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useEffect, useState } from 'react';
import { Link, useParams, useSearchParams } from 'react-router-dom';
import { apiClient } from '../../api/client';
import type { Coordinates, IncidentStatus } from '../../api/schemas';
import { IncidentMap } from '../../components/IncidentMap';
import { StatusBadge } from '../../components/StatusBadge';
import { useUiStore } from '../../stores/uiStore';
import { OrbitWsClient } from '../../ws/client';

export function TrackingPage() {
  const { ticketId } = useParams<{ ticketId: string }>();
  const [searchParams] = useSearchParams();
  const trackingToken = searchParams.get('token') ?? undefined;
  const queryClient = useQueryClient();

  const wsConnectionState = useUiStore((s) => s.wsConnectionState);
  const setWsConnectionState = useUiStore((s) => s.setWsConnectionState);

  const [liveStatus, setLiveStatus] = useState<IncidentStatus | null>(null);
  const [liveEtaSeconds, setLiveEtaSeconds] = useState<number | null>(null);
  const [liveUnitLocation, setLiveUnitLocation] = useState<Coordinates | null>(null);

  const snapshotQuery = useQuery({
    queryKey: ['tracking-snapshot', ticketId, trackingToken],
    enabled: Boolean(ticketId),
    queryFn: () => apiClient.getTrackingSnapshot(ticketId ?? '', trackingToken),
  });

  useEffect(() => {
    if (!ticketId) {
      return;
    }

    const client = new OrbitWsClient({
      routePath: `/track/${encodeURIComponent(ticketId)}`,
      channels: [`incident:${ticketId}:tracking`],
      trackingToken,
      onStateChange: setWsConnectionState,
      onGapDetected: () => {
        queryClient.invalidateQueries({
          queryKey: ['tracking-snapshot', ticketId, trackingToken],
        });
      },
      onEvent: (event) => {
        if (event.type === 'tracking.delta' && event.incidentId === ticketId) {
          setLiveStatus(event.incidentStatus);
          if (event.etaSeconds !== undefined) {
            setLiveEtaSeconds(event.etaSeconds);
          }
          if (event.unitLocation !== undefined) {
            setLiveUnitLocation(event.unitLocation);
          }
        }
      },
    });

    client.connect();
    return () => {
      client.disconnect();
      setWsConnectionState('disconnected');
    };
  }, [queryClient, setWsConnectionState, ticketId, trackingToken]);

  const snapshot = snapshotQuery.data;
  const displayStatus = liveStatus ?? snapshot?.status ?? 'new';
  const displayEtaSeconds = liveEtaSeconds ?? snapshot?.etaSeconds ?? null;
  const displayUnitLocation = liveUnitLocation ?? snapshot?.unitLocation ?? null;

  return (
    <div className="orbit-shell">
      <header className="orbit-header">
        <Link to="/" className="orbit-brand">
          ORBIT <span className="orbit-brand-sub">/ LIVE_TRACKING</span>
        </Link>
        <nav className="orbit-nav">
          <span className="orbit-mono" style={{ fontSize: '0.75rem' }}>
            WS: {wsConnectionState.toUpperCase()}
          </span>
        </nav>
      </header>

      <main className="orbit-main">
        {snapshotQuery.isLoading && <div className="orbit-card">Loading tracking status...</div>}
        {snapshotQuery.error && (
          <div className="orbit-error" role="alert">
            {snapshotQuery.error.message}
          </div>
        )}

        {snapshot && (
          <div className="orbit-grid-2">
            <section className="orbit-card">
              <div className="orbit-row" style={{ justifyContent: 'space-between' }}>
                <StatusBadge status={displayStatus} />
                <span className="orbit-mono" style={{ fontSize: '0.8rem' }}>
                  Ticket: {snapshot.incidentId}
                </span>
              </div>

              <h1 className="orbit-title" style={{ marginTop: '0.75rem' }}>
                {displayEtaSeconds !== null
                  ? `Estimated Arrival: ${Math.max(1, Math.ceil(displayEtaSeconds / 60))} min`
                  : 'Responder Status Updating'}
              </h1>
              <p className="orbit-subtitle">
                {snapshot.aiSummary ?? 'Emergency ticket received by dispatch.'}
              </p>

              <div className="orbit-mono" style={{ fontSize: '0.8rem', color: 'var(--ink-muted)' }}>
                {snapshot.assignedUnitId && <div>Assigned Unit: {snapshot.assignedUnitId}</div>}
                {snapshot.callerLocation?.address && (
                  <div>Location: {snapshot.callerLocation.address}</div>
                )}
                <div>Updated: {snapshot.updatedAt}</div>
              </div>
            </section>

            <section className="orbit-card">
              <IncidentMap
                incidents={
                  snapshot.callerLocation
                    ? [
                        {
                          id: snapshot.incidentId,
                          position: snapshot.callerLocation,
                          label: 'Incident',
                        },
                      ]
                    : []
                }
                responders={
                  displayUnitLocation
                    ? [
                        {
                          unitId: snapshot.assignedUnitId ?? 'RESPONDER',
                          serviceType: 'ambulance',
                          position: displayUnitLocation,
                          status: 'dispatched',
                        },
                      ]
                    : []
                }
                height="340px"
              />
            </section>
          </div>
        )}
      </main>
    </div>
  );
}
