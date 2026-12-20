import { useCallback, useEffect, useRef, useState } from 'react';
import { Link } from 'react-router-dom';
import { ApiError, apiClient } from '../../api/client';
import type {
  Coordinates,
  ResponderAssignmentSnapshot,
  ResponderDutyStatus,
  ServiceType,
} from '../../api/schemas';
import { IncidentMap } from '../../components/IncidentMap';
import { useUiStore } from '../../stores/uiStore';
import { OrbitWsClient } from '../../ws/client';

const PING_THROTTLE_MS = 2000;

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
  const [errorMessage, setErrorMessage] = useState<string | null>(null);

  const seqRef = useRef(0);
  const lastPingAtRef = useRef(0);
  const watchIdRef = useRef<number | null>(null);
  const unitIdRef = useRef(unitId);
  unitIdRef.current = unitId;

  const fetchAssignmentSnapshot = useCallback(async () => {
    try {
      const trimmedUnitId = unitIdRef.current.trim();
      const active = await apiClient.getActiveResponderAssignment(
        trimmedUnitId.length > 0 ? trimmedUnitId : undefined
      );
      setAssignment(active);
      if (active) {
        setDutyStatus('dispatched');
      }
    } catch {
      // Responder may not have an active assignment yet.
    }
  }, []);

  useEffect(() => {
    if (dutyStatus === 'off-duty' || unitId.trim().length === 0) {
      return;
    }

    fetchAssignmentSnapshot();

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
  }, [dutyStatus, fetchAssignmentSnapshot, serviceType, setWsConnectionState, unitId]);

  useEffect(() => {
    if (dutyStatus === 'off-duty' || !navigator.geolocation) {
      if (watchIdRef.current !== null && navigator.geolocation) {
        navigator.geolocation.clearWatch(watchIdRef.current);
        watchIdRef.current = null;
      }
      return;
    }

    watchIdRef.current = navigator.geolocation.watchPosition(
      (position) => {
        const nextCoords: Coordinates = {
          lat: position.coords.latitude,
          lng: position.coords.longitude,
        };
        setCurrentLocation(nextCoords);

        const now = Date.now();
        if (now - lastPingAtRef.current < PING_THROTTLE_MS) {
          return;
        }
        lastPingAtRef.current = now;
        seqRef.current += 1;
        const seq = seqRef.current;
        setSeqCount(seq);

        apiClient
          .pingResponderLocation(
            {
              lat: nextCoords.lat,
              lng: nextCoords.lng,
              accuracy: position.coords.accuracy,
              heading: position.coords.heading ?? undefined,
              observedAt: new Date(position.timestamp).toISOString(),
              seq,
            },
            unitIdRef.current.trim() || undefined
          )
          .catch((err) => {
            if (err instanceof ApiError || err instanceof Error) {
              setErrorMessage(err.message);
            }
          });
      },
      (geoError) => {
        setErrorMessage(geoError.message);
      },
      { enableHighAccuracy: true, maximumAge: 2000 }
    );

    return () => {
      if (watchIdRef.current !== null && navigator.geolocation) {
        navigator.geolocation.clearWatch(watchIdRef.current);
        watchIdRef.current = null;
      }
    };
  }, [dutyStatus]);

  const handleToggleDuty = async (event: React.FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (isTogglingDuty) {
      return;
    }
    setErrorMessage(null);
    setIsTogglingDuty(true);
    const nextStatus = dutyStatus === 'off-duty' ? 'on-duty' : 'off-duty';

    try {
      const result = await apiClient.setResponderDuty({
        unitId: unitId.trim(),
        serviceType,
        status: nextStatus,
        phoneNumber: nextStatus === 'on-duty' ? phoneNumber.trim() : undefined,
        location: currentLocation ?? undefined,
      });
      if (result.status === 'on-duty') {
        try {
          await apiClient.refreshAdminSession();
        } catch {
          // Duty toggle does not require an authenticated session cookie.
        }
      }
      setDutyStatus(result.status);
      if (result.status === 'off-duty') {
        setAssignment(null);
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
      const result = await apiClient.acknowledgeAssignment(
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
            WS: {wsConnectionState.toUpperCase()}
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

            {errorMessage && (
              <div className="orbit-error" role="alert">
                {errorMessage}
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
              <div>GPS Sequence Sent: #{seqCount}</div>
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
