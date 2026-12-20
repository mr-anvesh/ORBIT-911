import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useEffect, useMemo, useState } from 'react';
import { Link, useNavigate } from 'react-router-dom';
import { ApiError, apiClient } from '../../api/client';
import { SERVICE_TYPES } from '../../api/schemas';
import type {
  Coordinates,
  IncidentDetail,
  IncidentStatus,
  IncidentSummary,
  ListIncidentsResponse,
  ServiceType,
  WsMapResponderDelta,
} from '../../api/schemas';
import { IncidentMap } from '../../components/IncidentMap';
import type { MapIncidentMarker, MapResponderMarker } from '../../components/IncidentMap';
import { StatusBadge } from '../../components/StatusBadge';
import { useUiStore } from '../../stores/uiStore';
import { OrbitWsClient } from '../../ws/client';

const FILTER_STATUSES: readonly (IncidentStatus | 'all')[] = [
  'all',
  'new',
  'ai_analyzed',
  'approved',
  'dispatched',
  'resolved',
  'rejected',
];

function upsertIncidentSummary(
  existing: readonly IncidentSummary[],
  incoming: IncidentSummary
): IncidentSummary[] {
  const index = existing.findIndex((item) => item.id === incoming.id);
  if (index === -1) {
    return [incoming, ...existing];
  }
  const next = [...existing];
  next[index] = incoming;
  return next;
}

export function AdminDashboardPage() {
  const navigate = useNavigate();
  const queryClient = useQueryClient();

  const activeJurisdictionId = useUiStore((s) => s.activeJurisdictionId);
  const selectedIncidentId = useUiStore((s) => s.selectedIncidentId);
  const wsConnectionState = useUiStore((s) => s.wsConnectionState);
  const setActiveJurisdictionId = useUiStore((s) => s.setActiveJurisdictionId);
  const setSelectedIncidentId = useUiStore((s) => s.setSelectedIncidentId);
  const setWsConnectionState = useUiStore((s) => s.setWsConnectionState);
  const setLastSyncError = useUiStore((s) => s.setLastSyncError);

  const [statusFilter, setStatusFilter] = useState<IncidentStatus | 'all'>('all');
  const [adminLocation, setAdminLocation] = useState<Coordinates>();
  const [cursor, setCursor] = useState<string | undefined>(undefined);
  const [dispatchDraft, setDispatchDraft] = useState<{
    incidentId: string;
    services: readonly ServiceType[];
  } | null>(null);
  const [responderMap, setResponderMap] = useState<Record<string, WsMapResponderDelta>>({});

  const sessionQuery = useQuery({
    queryKey: ['admin-session'],
    queryFn: () => apiClient.getAdminSession(),
    retry: false,
  });

  const hasAdminSession = Boolean(sessionQuery.data);

  useEffect(() => {
    if (!hasAdminSession || !navigator.geolocation) {
      return;
    }

    let active = true;
    navigator.geolocation.getCurrentPosition(
      ({ coords }) => {
        if (active) {
          setAdminLocation({ lat: coords.latitude, lng: coords.longitude });
        }
      },
      undefined,
      { timeout: 5000 }
    );

    return () => {
      active = false;
    };
  }, [hasAdminSession]);

  useEffect(() => {
    if (sessionQuery.error instanceof ApiError && sessionQuery.error.status === 401) {
      navigate('/admin/login', { replace: true });
    }
  }, [navigate, sessionQuery.error]);

  useEffect(() => {
    if (sessionQuery.data) {
      setActiveJurisdictionId(sessionQuery.data.jurisdictionId);
    }
  }, [sessionQuery.data, setActiveJurisdictionId]);

  const incidentsQueryKey = useMemo(
    () => ['incidents', activeJurisdictionId, statusFilter, cursor] as const,
    [activeJurisdictionId, statusFilter, cursor]
  );

  const incidentsQuery = useQuery({
    queryKey: incidentsQueryKey,
    enabled: hasAdminSession,
    queryFn: () =>
      apiClient.listIncidents({
        jurisdictionId: activeJurisdictionId ?? undefined,
        status: statusFilter === 'all' ? undefined : statusFilter,
        cursor,
        limit: 25,
      }),
  });

  const detailQuery = useQuery({
    queryKey: ['incident-detail', selectedIncidentId],
    enabled: Boolean(sessionQuery.data && selectedIncidentId),
    queryFn: () => apiClient.getIncidentDetail(selectedIncidentId ?? ''),
    refetchInterval: (query) => (query.state.data?.aiStatus === 'pending' ? 3000 : false),
  });

  useEffect(() => {
    const jurisdictionId = sessionQuery.data?.jurisdictionId;
    if (!jurisdictionId) {
      return;
    }

    const client = new OrbitWsClient({
      routePath: '/admin',
      channels: [`jurisdiction:${jurisdictionId}:incidents`, `jurisdiction:${jurisdictionId}:map`],
      onStateChange: (nextState) => {
        setWsConnectionState(nextState);
      },
      onGapDetected: () => {
        queryClient.invalidateQueries({ queryKey: ['incidents'] });
        if (selectedIncidentId) {
          queryClient.invalidateQueries({ queryKey: ['incident-detail', selectedIncidentId] });
        }
      },
      onError: (err) => {
        setLastSyncError(err.message);
      },
      onEvent: (event) => {
        if (event.type === 'incident.delta') {
          queryClient.setQueryData<ListIncidentsResponse>(incidentsQueryKey, (prev) => {
            if (!prev) {
              return prev;
            }
            return {
              ...prev,
              incidents: upsertIncidentSummary(prev.incidents, event.incident),
            };
          });
          if (selectedIncidentId === event.incidentId) {
            queryClient.invalidateQueries({ queryKey: ['incident-detail', event.incidentId] });
          }
        } else if (event.type === 'map.delta') {
          setResponderMap((prev) => {
            const next = { ...prev };
            for (const update of event.updates) {
              next[update.unitId] = update;
            }
            return next;
          });
        }
      },
    });

    client.connect();
    return () => {
      client.disconnect();
      setWsConnectionState('disconnected');
    };
  }, [
    incidentsQueryKey,
    queryClient,
    selectedIncidentId,
    sessionQuery.data?.jurisdictionId,
    setLastSyncError,
    setWsConnectionState,
  ]);

  const dispatchMutation = useMutation({
    mutationFn: async ({
      incident,
      services,
    }: {
      incident: IncidentDetail;
      services: readonly ServiceType[];
    }) => {
      let dispatchVersion = incident.version;
      if (incident.status === 'ai_analyzed' || incident.status === 'new') {
        const approved = await apiClient.approveIncident(incident.id, {
          expectedVersion: incident.version,
          dispatchServices: services,
        });
        queryClient.setQueryData(['incident-detail', approved.id], approved);
        dispatchVersion = approved.version;
      }

      return apiClient.dispatchIncident(incident.id, {
        expectedIncidentVersion: dispatchVersion,
        idempotencyKey: crypto.randomUUID(),
        services,
      });
    },
    onSettled: async (_, __, { incident }) => {
      await Promise.all([
        queryClient.invalidateQueries({ queryKey: ['incident-detail', incident.id] }),
        queryClient.invalidateQueries({ queryKey: ['incidents'] }),
      ]);
    },
  });

  const resolveMutation = useMutation({
    mutationFn: (incident: IncidentDetail) =>
      apiClient.resolveIncident(incident.id, { expectedVersion: incident.version }),
    onSuccess: (updated) => {
      queryClient.setQueryData(['incident-detail', updated.id], updated);
      queryClient.invalidateQueries({ queryKey: ['incidents'] });
    },
  });

  const handleLogout = async () => {
    await apiClient.logoutAdmin().catch(() => undefined);
    queryClient.clear();
    navigate('/admin/login', { replace: true });
  };

  const incidents = incidentsQuery.data?.incidents ?? [];

  const incidentMarkers: MapIncidentMarker[] = incidents
    .filter((item) => item.callerLocation !== null)
    .map((item) => ({
      id: item.id,
      position: {
        lat: item.callerLocation?.lat ?? 0,
        lng: item.callerLocation?.lng ?? 0,
      },
      label: item.aiClassification ?? item.id.slice(0, 8),
      status: item.status,
    }));

  const responderMarkers: MapResponderMarker[] = Object.values(responderMap).map((unit) => ({
    unitId: unit.unitId,
    serviceType: unit.serviceType,
    position: unit.location,
    status: unit.status,
  }));

  const selectedDetail = detailQuery.data ?? null;
  const canDispatch =
    selectedDetail?.status === 'ai_analyzed' ||
    selectedDetail?.status === 'approved' ||
    selectedDetail?.status === 'dispatched' ||
    (selectedDetail?.status === 'new' && selectedDetail.aiStatus === 'manual_review_required');
  const aiSuggestedServices =
    selectedDetail?.status === 'ai_analyzed' && selectedDetail.aiStatus === 'completed'
      ? selectedDetail.aiRecommendedDispatch
      : [];
  const selectedDispatchServices =
    dispatchDraft && dispatchDraft.incidentId === selectedIncidentId
      ? dispatchDraft.services
      : (selectedDetail?.aiRecommendedDispatch ?? []);
  const assignedServices = new Set(
    selectedDetail?.assignments
      ?.filter(
        (assignment) =>
          assignment.releasedAt == null &&
          assignment.status !== 'completed' &&
          assignment.status !== 'cancelled'
      )
      .map((assignment) => assignment.serviceType)
  );
  const servicesToDispatch = selectedDispatchServices.filter(
    (service) => !assignedServices.has(service)
  );
  const actionPending = dispatchMutation.isPending || resolveMutation.isPending;
  const currentDispatch =
    dispatchMutation.variables?.incident.id === selectedIncidentId ? dispatchMutation : null;
  const currentResolve =
    resolveMutation.variables?.id === selectedIncidentId ? resolveMutation : null;
  const actionError = currentResolve?.error ?? currentDispatch?.error;

  useEffect(() => {
    setDispatchDraft(null);
  }, [selectedIncidentId]);

  return (
    <div className="orbit-shell">
      <header className="orbit-header">
        <Link to="/" className="orbit-brand">
          ORBIT <span className="orbit-brand-sub">/ DISPATCHER_CONSOLE</span>
        </Link>
        <nav className="orbit-nav">
          <span className="orbit-mono" style={{ fontSize: '0.75rem' }}>
            WS: {wsConnectionState.toUpperCase()}
          </span>
          {sessionQuery.data && (
            <span className="orbit-mono" style={{ fontSize: '0.75rem' }}>
              {sessionQuery.data.email}
            </span>
          )}
          <button
            type="button"
            className="orbit-button orbit-button--secondary"
            onClick={handleLogout}
          >
            Sign Out
          </button>
        </nav>
      </header>

      <main className="orbit-main">
        <div style={{ marginBottom: '1rem' }} className="orbit-row">
          {FILTER_STATUSES.map((status) => (
            <button
              key={status}
              type="button"
              className={
                statusFilter === status ? 'orbit-button' : 'orbit-button orbit-button--secondary'
              }
              onClick={() => {
                setCursor(undefined);
                setStatusFilter(status);
              }}
            >
              {status.toUpperCase()}
            </button>
          ))}
        </div>

        <div style={{ marginBottom: '1.5rem' }}>
          <IncidentMap
            center={adminLocation}
            incidents={incidentMarkers}
            responders={responderMarkers}
            selectedIncidentId={selectedIncidentId}
            onSelectIncident={setSelectedIncidentId}
            height="320px"
          />
        </div>

        <div className="orbit-grid-2">
          <section className="orbit-card">
            <h2 className="orbit-title" style={{ fontSize: '1.15rem' }}>
              Active Incidents ({incidents.length})
            </h2>
            {incidentsQuery.isLoading && <div>Loading incidents...</div>}
            {incidentsQuery.error && (
              <div className="orbit-error">{incidentsQuery.error.message}</div>
            )}

            <div className="orbit-list">
              {incidents.map((incident) => (
                <button
                  key={incident.id}
                  type="button"
                  className={
                    incident.id === selectedIncidentId
                      ? 'orbit-list-item orbit-list-item--selected'
                      : 'orbit-list-item'
                  }
                  onClick={() => setSelectedIncidentId(incident.id)}
                >
                  <div className="orbit-row" style={{ justifyContent: 'space-between' }}>
                    <StatusBadge status={incident.status} />
                    <span className="orbit-mono" style={{ fontSize: '0.75rem' }}>
                      v{incident.version} · {incident.aiSeverity ?? 'unclassified'}
                    </span>
                  </div>
                  <div style={{ marginTop: '0.5rem', fontWeight: 600 }}>
                    {incident.aiSummary ?? 'Pending AI triage summary'}
                  </div>
                  <div
                    className="orbit-mono"
                    style={{ fontSize: '0.75rem', color: 'var(--ink-muted)', marginTop: '0.25rem' }}
                  >
                    {incident.callerLocation?.address ?? incident.id}
                  </div>
                </button>
              ))}
            </div>

            {incidentsQuery.data?.hasMore && incidentsQuery.data.nextCursor && (
              <button
                type="button"
                className="orbit-button orbit-button--secondary"
                style={{ marginTop: '1rem' }}
                onClick={() => setCursor(incidentsQuery.data?.nextCursor ?? undefined)}
              >
                Load Next Page
              </button>
            )}
          </section>

          <section className="orbit-card">
            <h2 className="orbit-title" style={{ fontSize: '1.15rem' }}>
              Incident Detail
            </h2>
            {!selectedIncidentId && (
              <p className="orbit-subtitle">Select an incident from the list or map to inspect.</p>
            )}
            {selectedIncidentId && detailQuery.isLoading && <div>Loading detail...</div>}
            {detailQuery.error && <div className="orbit-error">{detailQuery.error.message}</div>}
            {actionError && <div className="orbit-error">{actionError.message}</div>}

            {selectedDetail && (
              <div>
                <div className="orbit-row" style={{ justifyContent: 'space-between' }}>
                  <StatusBadge status={selectedDetail.status} />
                  <span className="orbit-mono" style={{ fontSize: '0.8rem' }}>
                    ID: {selectedDetail.id} (v{selectedDetail.version})
                  </span>
                </div>

                <p style={{ marginTop: '0.75rem' }}>
                  {selectedDetail.aiSummary ?? 'No AI summary yet.'}
                </p>

                {selectedDetail.transcript && (
                  <div style={{ marginBottom: '0.75rem' }}>
                    <div className="orbit-label">Transcript</div>
                    <pre
                      className="orbit-mono"
                      style={{
                        whiteSpace: 'pre-wrap',
                        fontSize: '0.8rem',
                        background: '#faf9f6',
                        padding: '0.65rem',
                        borderRadius: '6px',
                      }}
                    >
                      {selectedDetail.transcript}
                    </pre>
                  </div>
                )}

                {selectedDetail.aiStatus === 'pending' && (
                  <p className="orbit-subtitle">Waiting for Groq AI recommendations.</p>
                )}

                {canDispatch && (
                  <fieldset
                    className="orbit-field"
                    disabled={actionPending}
                    style={{
                      border: '1px solid var(--border)',
                      borderRadius: '6px',
                      padding: '0.75rem',
                    }}
                  >
                    <legend className="orbit-label">Dispatch Services</legend>
                    {aiSuggestedServices.length > 0 && (
                      <p className="orbit-subtitle">
                        Groq AI suggested {aiSuggestedServices.join(', ')}.
                      </p>
                    )}
                    {selectedDetail.aiStatus === 'manual_review_required' &&
                      selectedDetail.status === 'new' && (
                        <p className="orbit-subtitle">
                          Groq AI recommendations are unavailable. Select services manually.
                        </p>
                      )}
                    <div className="orbit-row" style={{ gap: '1rem' }}>
                      {SERVICE_TYPES.map((service) => (
                        <label
                          key={service}
                          style={{
                            display: 'inline-flex',
                            alignItems: 'center',
                            gap: '0.4rem',
                            cursor: 'pointer',
                            textTransform: 'capitalize',
                            fontSize: '0.875rem',
                          }}
                        >
                          <input
                            type="checkbox"
                            checked={
                              assignedServices.has(service) ||
                              selectedDispatchServices.includes(service)
                            }
                            disabled={assignedServices.has(service)}
                            onChange={(event) => {
                              const checked = event.target.checked;
                              setDispatchDraft({
                                incidentId: selectedDetail.id,
                                services: SERVICE_TYPES.filter((item) =>
                                  item === service
                                    ? checked
                                    : selectedDispatchServices.includes(item)
                                ),
                              });
                            }}
                          />
                          {service}
                          {assignedServices.has(service) && ' (assigned)'}
                        </label>
                      ))}
                    </div>
                  </fieldset>
                )}

                {selectedDetail.status !== 'resolved' &&
                  currentDispatch?.data?.coverage.map((coverage) => (
                    <p key={coverage.serviceType} role="status" className="orbit-subtitle">
                      {coverage.status === 'no_unit_available'
                        ? `No available unit for ${coverage.serviceType}.`
                        : `${coverage.serviceType}: ${coverage.status.replaceAll('_', ' ')}`}
                    </p>
                  ))}

                <div className="orbit-row">
                  {canDispatch && (
                    <button
                      type="button"
                      className="orbit-button orbit-button--danger"
                      disabled={actionPending || servicesToDispatch.length === 0}
                      onClick={() => {
                        resolveMutation.reset();
                        dispatchMutation.mutate({
                          incident: selectedDetail,
                          services: servicesToDispatch,
                        });
                      }}
                    >
                      {currentDispatch?.isPending ? 'Dispatching…' : 'Dispatch'}
                    </button>
                  )}
                  {selectedDetail.status === 'dispatched' && (
                    <button
                      type="button"
                      className="orbit-button orbit-button--secondary"
                      disabled={actionPending}
                      onClick={() => resolveMutation.mutate(selectedDetail)}
                    >
                      {currentResolve?.isPending ? 'Resolving…' : 'Resolve'}
                    </button>
                  )}
                </div>
              </div>
            )}
          </section>
        </div>
      </main>
    </div>
  );
}
