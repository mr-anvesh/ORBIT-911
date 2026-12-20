import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useEffect, useMemo, useState } from 'react';
import { Link, useNavigate } from 'react-router-dom';
import { ApiError, apiClient } from '../../api/client';
import { SERVICE_TYPES } from '../../api/schemas';
import type {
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
  const [cursor, setCursor] = useState<string | undefined>(undefined);
  const [actionNotes, setActionNotes] = useState('');
  const [actionError, setActionError] = useState<string | null>(null);
  const [selectedDispatchServices, setSelectedDispatchServices] = useState<ServiceType[]>([
    'ambulance',
  ]);
  const [responderMap, setResponderMap] = useState<Record<string, WsMapResponderDelta>>({});

  const sessionQuery = useQuery({
    queryKey: ['admin-session'],
    queryFn: () => apiClient.getAdminSession(),
    retry: false,
  });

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
    enabled: Boolean(sessionQuery.data),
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

  const approveMutation = useMutation({
    mutationFn: ({
      incidentId,
      expectedVersion,
      dispatchServices,
    }: {
      incidentId: string;
      expectedVersion: number;
      dispatchServices?: readonly ServiceType[];
    }) =>
      apiClient.approveIncident(incidentId, {
        expectedVersion,
        notes: actionNotes.trim() || undefined,
        ...(dispatchServices !== undefined && dispatchServices.length > 0
          ? { dispatchServices }
          : {}),
      }),
    onSuccess: (updated) => {
      setActionError(null);
      setActionNotes('');
      queryClient.setQueryData(['incident-detail', updated.id], updated);
      queryClient.invalidateQueries({ queryKey: ['incidents'] });
    },
    onError: (err) => {
      setActionError(err instanceof Error ? err.message : 'Approve failed');
    },
  });

  const rejectMutation = useMutation({
    mutationFn: ({
      incidentId,
      expectedVersion,
    }: {
      incidentId: string;
      expectedVersion: number;
    }) =>
      apiClient.rejectIncident(incidentId, {
        expectedVersion,
        reason: actionNotes.trim() || 'Rejected by dispatcher',
      }),
    onSuccess: (updated) => {
      setActionError(null);
      setActionNotes('');
      queryClient.setQueryData(['incident-detail', updated.id], updated);
      queryClient.invalidateQueries({ queryKey: ['incidents'] });
    },
    onError: (err) => {
      setActionError(err instanceof Error ? err.message : 'Reject failed');
    },
  });

  const dispatchMutation = useMutation({
    mutationFn: ({
      incidentId,
      expectedVersion,
    }: {
      incidentId: string;
      expectedVersion: number;
    }) =>
      apiClient.dispatchIncident(incidentId, {
        expectedIncidentVersion: expectedVersion,
        idempotencyKey: crypto.randomUUID(),
      }),
    onSuccess: (_, variables) => {
      setActionError(null);
      queryClient.invalidateQueries({ queryKey: ['incident-detail', variables.incidentId] });
      queryClient.invalidateQueries({ queryKey: ['incidents'] });
    },
    onError: (err) => {
      setActionError(err instanceof Error ? err.message : 'Dispatch failed');
    },
  });

  const resolveMutation = useMutation({
    mutationFn: ({
      incidentId,
      expectedVersion,
    }: {
      incidentId: string;
      expectedVersion: number;
    }) =>
      apiClient.resolveIncident(incidentId, {
        expectedVersion,
        notes: actionNotes.trim() || undefined,
      }),
    onSuccess: (updated) => {
      setActionError(null);
      setActionNotes('');
      queryClient.setQueryData(['incident-detail', updated.id], updated);
      queryClient.invalidateQueries({ queryKey: ['incidents'] });
    },
    onError: (err) => {
      setActionError(err instanceof Error ? err.message : 'Resolve failed');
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
      severity: item.aiSeverity,
    }));

  const responderMarkers: MapResponderMarker[] = Object.values(responderMap).map((unit) => ({
    unitId: unit.unitId,
    serviceType: unit.serviceType,
    position: unit.location,
    status: unit.status,
  }));

  const selectedDetail = detailQuery.data ?? null;
  const needsManualDispatchServices =
    selectedDetail !== null &&
    (selectedDetail.aiStatus === 'manual_review_required' ||
      selectedDetail.aiRecommendedDispatch.length === 0);

  useEffect(() => {
    setSelectedDispatchServices(['ambulance']);
  }, [selectedIncidentId]);

  const toggleDispatchService = (service: ServiceType) => {
    setSelectedDispatchServices((prev) =>
      prev.includes(service) ? prev.filter((item) => item !== service) : [...prev, service]
    );
  };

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
              Incident Detail &amp; OCC Actions
            </h2>
            {!selectedIncidentId && (
              <p className="orbit-subtitle">Select an incident from the list or map to inspect.</p>
            )}
            {selectedIncidentId && detailQuery.isLoading && <div>Loading detail...</div>}
            {actionError && <div className="orbit-error">{actionError}</div>}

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

                <div className="orbit-field">
                  <label className="orbit-label" htmlFor="dispatcher-notes">
                    Dispatcher Notes / Rejection Reason
                  </label>
                  <input
                    id="dispatcher-notes"
                    className="orbit-input"
                    type="text"
                    value={actionNotes}
                    onChange={(e) => setActionNotes(e.target.value)}
                    placeholder="Optional notes or rejection reason"
                  />
                </div>

                {needsManualDispatchServices && (
                  <fieldset
                    className="orbit-field"
                    style={{
                      border: '1px solid var(--border)',
                      borderRadius: '6px',
                      padding: '0.75rem',
                    }}
                  >
                    <legend className="orbit-label">
                      Dispatch Services (Manual Selection Required)
                    </legend>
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
                            checked={selectedDispatchServices.includes(service)}
                            onChange={() => toggleDispatchService(service)}
                          />
                          {service}
                        </label>
                      ))}
                    </div>
                    {selectedDispatchServices.length === 0 && (
                      <div className="orbit-error" style={{ marginTop: '0.5rem', marginBottom: 0 }}>
                        Select at least one service to approve this incident.
                      </div>
                    )}
                  </fieldset>
                )}

                <div className="orbit-row">
                  <button
                    type="button"
                    className="orbit-button"
                    disabled={
                      approveMutation.isPending ||
                      (needsManualDispatchServices && selectedDispatchServices.length === 0)
                    }
                    onClick={() =>
                      approveMutation.mutate({
                        incidentId: selectedDetail.id,
                        expectedVersion: selectedDetail.version,
                        ...(needsManualDispatchServices
                          ? { dispatchServices: selectedDispatchServices }
                          : {}),
                      })
                    }
                  >
                    Approve
                  </button>
                  <button
                    type="button"
                    className="orbit-button orbit-button--danger"
                    disabled={dispatchMutation.isPending}
                    onClick={() =>
                      dispatchMutation.mutate({
                        incidentId: selectedDetail.id,
                        expectedVersion: selectedDetail.version,
                      })
                    }
                  >
                    Trigger Dispatch
                  </button>
                  <button
                    type="button"
                    className="orbit-button orbit-button--secondary"
                    disabled={resolveMutation.isPending}
                    onClick={() =>
                      resolveMutation.mutate({
                        incidentId: selectedDetail.id,
                        expectedVersion: selectedDetail.version,
                      })
                    }
                  >
                    Resolve
                  </button>
                  <button
                    type="button"
                    className="orbit-button orbit-button--secondary"
                    disabled={rejectMutation.isPending}
                    onClick={() =>
                      rejectMutation.mutate({
                        incidentId: selectedDetail.id,
                        expectedVersion: selectedDetail.version,
                      })
                    }
                  >
                    Reject
                  </button>
                </div>
              </div>
            )}
          </section>
        </div>
      </main>
    </div>
  );
}
