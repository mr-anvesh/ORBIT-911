import { useCallback, useEffect, useRef, useState } from 'react';
import { Link } from 'react-router-dom';
import { ApiError, apiClient, standaloneResponderApi } from '../../api/client';
import type {
  Coordinates,
  ResponderAssignmentSnapshot,
  ResponderDutyStatus,
  ServiceType,
} from '../../api/schemas';
import { IncidentMap } from '../../components/IncidentMap';
import { useUiStore } from '../../stores/uiStore';
import { OrbitWsClient } from '../../ws/client';

const LOCATION_PING_INTERVAL_MS = 5000;

export function ResponderPage() {
  const wsConnectionState = useUiStore((s) => s.wsConnectionState);
  const setWsConnectionState = useUiStore((s) => s.setWsConnectionState);

  const [unitId, setUnitId] = useState('');
  const [serviceType, setServiceType] = useState<ServiceType>('police');
  const [phoneNumber, setPhoneNumber] = useState('');
  const [dutyStatus, setDutyStatus] = useState<ResponderDutyStatus>('off-duty');
  const [currentLocation, setCurrentLocation] = useState<Coordinates | null>(null);
  const [assignment, setAssignment] = useState<ResponderAssignmentSnapshot | null>(null);
  const [seqCount, setSeqCount] = useState(0);
  const [isAcknowledging, setIsAcknowledging] = useState(false);
  const [isTogglingDuty, setIsTogglingDuty] = useState(false);
  const [useStandaloneResponder, setUseStandaloneResponder] = useState(false);
  const responderApi = useStandaloneResponder ? standaloneResponderApi : apiClient;
  const [errorMessage, setErrorMessage] = useState<string | null>(null);

  const seqRef = useRef(0);
  const [locationError, setLocationError] = useState<string | null>(null);
  const unitIdRef = useRef(unitId);
  unitIdRef.current = unitId;

  const fetchAssignmentSnapshot = useCallback(async () => {
    try {
      const trimmedUnitId = unitIdRef.current.trim();
      const active = await responderApi.getActiveResponderAssignment(
        trimmedUnitId.length > 0 ? trimmedUnitId : undefined
      );
      setAssignment(active);
      setDutyStatus((status) => {
        if (status === 'off-duty') {
          return status;
        }
        return active ? 'dispatched' : 'on-duty';
      });
    } catch {
      // Responder may not have an active assignment yet.
    }
  }, [responderApi]);

  useEffect(() => {
    if (dutyStatus === 'off-duty' || unitId.trim().length === 0) {
      return;
    }

    fetchAssignmentSnapshot();
    if (useStandaloneResponder) {
      const interval = setInterval(fetchAssignmentSnapshot, LOCATION_PING_INTERVAL_MS);
      return () => clearInterval(interval);
    }

    const wsClient = new OrbitWsClient({
      routePath: '/responder',
      queryParams: { unitId: unitId.trim() },
      channels: [`unit:${unitId.trim()}:assignments`],
      onStateChange: setWsConnectionState,
      onGapDetected: () => {
        fetchAssignmentSnapshot();
      },
      onEvent: (event) => {
        if (event.type === 'assignment.delta') {
          if (event.status === 'cancelled' || event.status === 'completed') {
            setAssignment(null);
            setDutyStatus('on-duty');
            return;
          }
          setAssignment({
            assignmentId: event.assignmentId,
            incidentId: event.incidentId,
            unitId: event.unitId,
            serviceType,
            status: event.status,
            callerLocation: event.callerLocation ?? null,
            createdAt: event.timestamp,
          });
          setDutyStatus('dispatched');
        }
      },
    });

    wsClient.connect();
    return () => {
      wsClient.disconnect();
      setWsConnectionState('disconnected');
    };
  }, [dutyStatus, fetchAssignmentSnapshot, serviceType, setWsConnectionState, unitId, useStandaloneResponder]);

  const isOnDuty = dutyStatus !== 'off-duty';

  useEffect(() => {
    if (!isOnDuty || !navigator.geolocation) {
      return;
    }

    let stopped = false;
    let timeout: ReturnType<typeof setTimeout>;
    const scheduleNextFix = () => {
      if (!stopped) {
        timeout = setTimeout(reportLocation, LOCATION_PING_INTERVAL_MS);
      }
    };

    function reportLocation() {
      navigator.geolocation.getCurrentPosition(
        async (position) => {
          if (stopped) {
            return;
          }
          const nextCoords: Coordinates = {
            lat: position.coords.latitude,
            lng: position.coords.longitude,
          };
          setCurrentLocation(nextCoords);
          const seq = Math.max(Date.now() * 1000, seqRef.current + 1);
          seqRef.current = seq;

          try {
            const result = await responderApi.pingResponderLocation(
              {
                ...nextCoords,
                accuracy: position.coords.accuracy,
                heading: position.coords.heading ?? undefined,
                observedAt: new Date(position.timestamp).toISOString(),
                seq,
              },
              unitId.trim()
            );
            if (!stopped) {
              seqRef.current = Math.max(seqRef.current, result.latestSeq ?? seq);
              if (result.accepted) {
                setSeqCount((count) => count + 1);
              }
              setLocationError(result.accepted ? null : 'Location update was rejected. Retrying.');
            }
          } catch (err) {
            if (!stopped && err instanceof Error) {
              setLocationError(err.message);
            }
          } finally {
            scheduleNextFix();
          }
        },
        (geoError) => {
          if (!stopped) {
            setLocationError(geoError.message);
            scheduleNextFix();
          }
        },
        { enableHighAccuracy: true, maximumAge: 0, timeout: 10000 }
      );
    }

    reportLocation();
    return () => {
      stopped = true;
      clearTimeout(timeout);
    };
  }, [isOnDuty, responderApi, unitId]);

  const handleToggleDuty = async (event: React.FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (isTogglingDuty) {
      return;
    }
    setErrorMessage(null);
    setIsTogglingDuty(true);
    const nextStatus = dutyStatus === 'off-duty' ? 'on-duty' : 'off-duty';

    try {
      const dutyRequest = {
        unitId: unitId.trim(),
        serviceType,
        status: nextStatus,
        phoneNumber: nextStatus === 'on-duty' ? phoneNumber.trim() : undefined,
        location: currentLocation ?? undefined,
      } as const;
      let joiningStandalone = useStandaloneResponder;
      const result = await responderApi.setResponderDuty(dutyRequest).catch((error: unknown) => {
        if (error instanceof ApiError && error.details?.useStandaloneResponder === true) {
          joiningStandalone = true;
          return standaloneResponderApi.setResponderDuty(dutyRequest);
        }
        throw error;
      });
      const standalone = result.standalone ?? joiningStandalone;
      setUseStandaloneResponder(result.status === 'on-duty' && standalone);
      if (result.status === 'on-duty' && !standalone) {
        try {
          await apiClient.refreshAdminSession();
        } catch {
          // Duty toggle does not require an authenticated session cookie.
        }
      }
      setDutyStatus(result.status);
      if (result.status === 'off-duty') {
        setAssignment(null);
        setLocationError(null);
      }
    } catch (err) {
      const message =
        err instanceof ApiError || err instanceof Error ? err.message : 'Duty toggle failed';
      setErrorMessage(message);
    } finally {
      setIsTogglingDuty(false);
    }
  };

  const handleAcknowledgeAssignment = async () => {
    if (!assignment) {
      return;
    }
    setErrorMessage(null);
    setIsAcknowledging(true);
    try {
      const resolvedUnitId = assignment.unitId.trim() || unitId.trim();
      const result = await responderApi.acknowledgeAssignment(
        assignment.assignmentId,
        resolvedUnitId.length > 0 ? { unitId: resolvedUnitId } : {}
      );
      setAssignment((prev) => {
        if (!prev) {
          return result.assignment;
        }
        if (!result.assignment) {
          return { ...prev, status: 'acknowledged' };
        }
        return {
          ...prev,
          ...result.assignment,
          callerLocation: result.assignment.callerLocation ?? prev.callerLocation ?? null,
        };
      });
    } catch (err) {
      const message =
        err instanceof ApiError || err instanceof Error
          ? err.message
          : 'Assignment acknowledgement failed';
      setErrorMessage(message);
    } finally {
      setIsAcknowledging(false);
    }
  };

  return (
    <div className="orbit-shell">
      <header className="orbit-header">
        <Link to="/" className="orbit-brand">
          ORBIT <span className="orbit-brand-sub">/ RESPONDER_UNIT</span>
        </Link>
        <nav className="orbit-nav">
          <span className="orbit-mono" style={{ fontSize: '0.75rem' }}>
            {useStandaloneResponder ? 'ASSIGNMENTS: POLLING' : `WS: ${wsConnectionState.toUpperCase()}`}
          </span>
          <Link to="/admin">Admin Console</Link>
        </nav>
      </header>

      <main className="orbit-main">
        <div className="orbit-grid-2">
          <section className="orbit-card">
            <h1 className="orbit-title">Unit Duty &amp; GPS Telemetry</h1>
            <p className="orbit-subtitle">
              Streams throttled monotonic GPS pings to <code>/v1/responders/me/location</code> and
              subscribes to private assignment updates.
            </p>

            {(errorMessage || locationError) && (
              <div className="orbit-error" role="alert">
                {errorMessage || locationError}
              </div>
            )}

            <form onSubmit={handleToggleDuty}>
              <div className="orbit-field">
                <label className="orbit-label" htmlFor="unit-id">
                  Unit ID
                </label>
                <input
                  id="unit-id"
                  className="orbit-input"
                  required
                  disabled={dutyStatus !== 'off-duty'}
                  placeholder="UNIT-ALPHA-1"
                  value={unitId}
                  onChange={(e) => setUnitId(e.target.value)}
                />
              </div>

              <div className="orbit-field">
                <label className="orbit-label" htmlFor="service-type">
                  Service Type
                </label>
                <select
                  id="service-type"
                  className="orbit-select"
                  disabled={dutyStatus !== 'off-duty'}
                  value={serviceType}
                  onChange={(e) => {
                    const value = e.target.value;
                    if (value === 'police' || value === 'ambulance' || value === 'fire') {
                      setServiceType(value);
                    }
                  }}
                >
                  <option value="police">Police</option>
                  <option value="ambulance">Ambulance</option>
                  <option value="fire">Fire</option>
                </select>
              </div>

              <div className="orbit-field">
                <label className="orbit-label" htmlFor="unit-phone">
                  Dispatch Phone (E.164)
                </label>
                <input
                  id="unit-phone"
                  className="orbit-input"
                  type="tel"
                  required={dutyStatus === 'off-duty'}
                  disabled={dutyStatus !== 'off-duty'}
                  placeholder="+14155550199"
                  value={phoneNumber}
                  onChange={(e) => setPhoneNumber(e.target.value)}
                />
              </div>

              <button
                type="submit"
                className={
                  dutyStatus === 'off-duty' ? 'orbit-button' : 'orbit-button orbit-button--danger'
                }
              >
                {dutyStatus === 'off-duty' ? 'Go On-Duty' : 'Go Off-Duty'}
              </button>
            </form>

            <div
              className="orbit-mono"
              style={{ marginTop: '1rem', fontSize: '0.8rem', color: 'var(--ink-muted)' }}
            >
              <div>Duty Status: {dutyStatus.toUpperCase()}</div>
              <div>GPS Updates Accepted: {seqCount}</div>
              {currentLocation && (
                <div>
                  Location: {currentLocation.lat.toFixed(5)}, {currentLocation.lng.toFixed(5)}
                </div>
              )}
            </div>
          </section>

          <section className="orbit-card">
            <h2 className="orbit-title" style={{ fontSize: '1.15rem' }}>
              Active Assignment
            </h2>
            {!assignment ? (
              <p className="orbit-subtitle">No active dispatch assignment for this unit.</p>
            ) : (
              <div>
                <div
                  className="orbit-mono"
                  style={{ fontSize: '0.85rem', marginBottom: '0.75rem' }}
                >
                  <div>Assignment: {assignment.assignmentId}</div>
                  <div>Incident: {assignment.incidentId}</div>
                  <div>Status: {assignment.status.toUpperCase()}</div>
                </div>
                {(assignment.status === 'reserved' || assignment.status === 'calling') && (
                  <div style={{ marginBottom: '0.75rem' }}>
                    <button
                      type="button"
                      className="orbit-button"
                      disabled={isAcknowledging}
                      onClick={handleAcknowledgeAssignment}
                    >
                      {isAcknowledging ? 'Acknowledging...' : 'Acknowledge Assignment'}
                    </button>
                  </div>
                )}
                {assignment.callerLocation && (
                  <IncidentMap
                    incidents={[
                      {
                        id: assignment.incidentId,
                        position: assignment.callerLocation,
                        label: assignment.incidentId.slice(0, 8),
                      },
                    ]}
                    responders={
                      currentLocation
                        ? [
                            {
                              unitId: assignment.unitId,
                              serviceType: assignment.serviceType,
                              position: currentLocation,
                              status: dutyStatus,
                            },
                          ]
                        : []
                    }
                    height="260px"
                  />
                )}
              </div>
            )}
          </section>
        </div>
      </main>
    </div>
  );
}
