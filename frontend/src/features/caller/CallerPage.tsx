import Vapi from '@vapi-ai/web';
import { useCallback, useEffect, useRef, useState } from 'react';
import { Link } from 'react-router-dom';
import { ApiError, apiClient } from '../../api/client';
import type { CallerLocation, ManualIntakeResponse } from '../../api/schemas';

type CallStatus = 'idle' | 'connecting' | 'active' | 'ended';

interface TranscriptEntry {
  readonly id: string;
  readonly role: string;
  readonly text: string;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}

function formatDuration(seconds: number): string {
  const mins = Math.floor(seconds / 60);
  const secs = seconds % 60;
  return `${String(mins).padStart(2, '0')}:${String(secs).padStart(2, '0')}`;
}

export function CallerPage() {
  const [callStatus, setCallStatus] = useState<CallStatus>('idle');
  const [isMuted, setIsMuted] = useState(false);
  const [durationSeconds, setDurationSeconds] = useState(0);
  const [correlationId, setCorrelationId] = useState<string | null>(null);
  const [transcript, setTranscript] = useState<readonly TranscriptEntry[]>([]);
  const [callerLocation, setCallerLocation] = useState<CallerLocation | null>(null);
  const [manualTranscript, setManualTranscript] = useState('');
  const [callerPhone, setCallerPhone] = useState('');
  const [submittedIncident, setSubmittedIncident] = useState<ManualIntakeResponse | null>(null);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const [submittingManual, setSubmittingManual] = useState(false);

  const vapiRef = useRef<Vapi | null>(null);
  const timerRef = useRef<ReturnType<typeof setInterval> | null>(null);

  useEffect(() => {
    if (!navigator.geolocation) {
      return;
    }
    navigator.geolocation.getCurrentPosition(
      (position) => {
        setCallerLocation({
          lat: position.coords.latitude,
          lng: position.coords.longitude,
          source: 'browser_geolocation',
        });
      },
      () => {
        // Location permission is optional; manual intake still works without GPS.
      },
      { enableHighAccuracy: true, timeout: 5000 }
    );
  }, []);

  useEffect(() => {
    if (callStatus === 'active') {
      timerRef.current = setInterval(() => {
        setDurationSeconds((prev) => prev + 1);
      }, 1000);
    } else {
      if (timerRef.current !== null) {
        clearInterval(timerRef.current);
        timerRef.current = null;
      }
      if (callStatus === 'idle') {
        setDurationSeconds(0);
      }
    }

    return () => {
      if (timerRef.current !== null) {
        clearInterval(timerRef.current);
        timerRef.current = null;
      }
    };
  }, [callStatus]);

  useEffect(() => {
    return () => {
      if (vapiRef.current !== null) {
        try {
          vapiRef.current.stop();
        } catch {
          // Ignore teardown errors when unmounting mid-call.
        }
        vapiRef.current = null;
      }
    };
  }, []);

  const stopVoiceCall = useCallback(() => {
    if (vapiRef.current !== null) {
      try {
        vapiRef.current.stop();
      } catch {
        // Ignore stop errors if already ended.
      }
      vapiRef.current = null;
    }
    setCallStatus('ended');
  }, []);

  const startVoiceCall = useCallback(async () => {
    setErrorMessage(null);
    setSubmittedIncident(null);
    setTranscript([]);
    setDurationSeconds(0);
    setCallStatus('connecting');

    try {
      const session = await apiClient.createCallSession({
        callerLocation: callerLocation ?? undefined,
      });
      setCorrelationId(session.correlationId);

      const publicKey = import.meta.env.VITE_VAPI_PUBLIC_KEY;
      const assistantId = import.meta.env.VITE_VAPI_ASSISTANT_ID;

      if (!publicKey || !assistantId) {
        setCallStatus('idle');
        setErrorMessage(
          'Voice SDK keys (VITE_VAPI_PUBLIC_KEY / VITE_VAPI_ASSISTANT_ID) are not configured. Use the text intake form below with your generated correlation ID.'
        );
        return;
      }

      const vapi = new Vapi(publicKey);
      vapiRef.current = vapi;

      vapi.on('call-start', () => {
        setCallStatus('active');
      });

      vapi.on('call-end', () => {
        setCallStatus('ended');
      });

      vapi.on('message', (rawMessage: unknown) => {
        if (!isRecord(rawMessage)) {
          return;
        }
        if (
          rawMessage.type === 'transcript' &&
          rawMessage.transcriptType === 'final' &&
          typeof rawMessage.transcript === 'string'
        ) {
          const text = rawMessage.transcript.trim();
          if (text.length === 0) {
            return;
          }
          const role = typeof rawMessage.role === 'string' ? rawMessage.role : 'caller';
          setTranscript((prev) => [...prev, { id: `${Date.now()}-${prev.length}`, role, text }]);
        }
      });

      vapi.on('error', (rawError: unknown) => {
        const message =
          rawError instanceof Error ? rawError.message : 'Voice call encountered an error';
        setErrorMessage(message);
        setCallStatus('ended');
      });

      await vapi.start(assistantId, {
        metadata: {
          correlationId: session.correlationId,
        },
      });
    } catch (err) {
      const message =
        err instanceof ApiError || err instanceof Error
          ? err.message
          : 'Unable to start emergency call session.';
      setErrorMessage(message);
      setCallStatus('idle');
    }
  }, [callerLocation]);

  const toggleMute = useCallback(() => {
    if (vapiRef.current === null) {
      return;
    }
    const nextMuted = !isMuted;
    vapiRef.current.setMuted(nextMuted);
    setIsMuted(nextMuted);
  }, [isMuted]);

  const handleManualSubmit = useCallback(
    async (event: React.FormEvent<HTMLFormElement>) => {
      event.preventDefault();
      if (manualTranscript.trim().length === 0) {
        return;
      }
      setSubmittingManual(true);
      setErrorMessage(null);

      try {
        let activeCorrelationId = correlationId;
        if (!activeCorrelationId) {
          const session = await apiClient.createCallSession({
            callerLocation: callerLocation ?? undefined,
          });
          activeCorrelationId = session.correlationId;
          setCorrelationId(activeCorrelationId);
        }

        const result = await apiClient.submitManualIntake({
          transcript: manualTranscript.trim(),
          callerPhone: callerPhone.trim() || undefined,
          callerLocation: callerLocation ?? undefined,
          correlationId: activeCorrelationId,
        });
        setSubmittedIncident(result);
        setManualTranscript('');
      } catch (err) {
        const message =
          err instanceof ApiError || err instanceof Error
            ? err.message
            : 'Failed to submit emergency report.';
        setErrorMessage(message);
      } finally {
        setSubmittingManual(false);
      }
    },
    [callerLocation, callerPhone, correlationId, manualTranscript]
  );

  return (
    <div className="orbit-shell">
      <header className="orbit-header">
        <Link to="/" className="orbit-brand">
          ORBIT <span className="orbit-brand-sub">/ EMERGENCY_DISPATCH</span>
        </Link>
        <nav className="orbit-nav">
          <Link to="/responder">Responder Console</Link>
          <Link to="/admin">Admin Console</Link>
        </nav>
      </header>

      <main className="orbit-main">
        <div className="orbit-grid-2">
          <section className="orbit-card">
            <h1 className="orbit-title">Emergency 911 Voice &amp; Text Intake</h1>
            <p className="orbit-subtitle">
              Initiating a call reserves a gateway correlation ID before connecting to Vapi AI so
              your emergency is persisted without delay.
            </p>

            {errorMessage && (
              <div className="orbit-error" role="alert">
                {errorMessage}
              </div>
            )}

            <div className="orbit-row" style={{ marginBottom: '1rem' }}>
              {callStatus === 'idle' || callStatus === 'ended' ? (
                <button
                  type="button"
                  className="orbit-button orbit-button--danger"
                  onClick={startVoiceCall}
                >
                  Start Emergency Call
                </button>
              ) : (
                <>
                  <button
                    type="button"
                    className="orbit-button orbit-button--danger"
                    onClick={stopVoiceCall}
                  >
                    End Call ({formatDuration(durationSeconds)})
                  </button>
                  <button
                    type="button"
                    className="orbit-button orbit-button--secondary"
                    onClick={toggleMute}
                  >
                    {isMuted ? 'Unmute Mic' : 'Mute Mic'}
                  </button>
                </>
              )}
            </div>

            <div className="orbit-mono" style={{ fontSize: '0.8rem', color: 'var(--ink-muted)' }}>
              <div>Status: {callStatus.toUpperCase()}</div>
              {correlationId && <div>Correlation ID: {correlationId}</div>}
              {callerLocation && (
                <div>
                  GPS: {callerLocation.lat.toFixed(5)}, {callerLocation.lng.toFixed(5)}
                </div>
              )}
            </div>

            {transcript.length > 0 && (
              <div style={{ marginTop: '1rem' }}>
                <div className="orbit-label">Live Transcript</div>
                <ul className="orbit-list" style={{ paddingLeft: 0, listStyle: 'none' }}>
                  {transcript.map((entry) => (
                    <li key={entry.id} className="orbit-list-item">
                      <strong className="orbit-mono">{entry.role}:</strong> {entry.text}
                    </li>
                  ))}
                </ul>
              </div>
            )}
          </section>

          <section className="orbit-card">
            <h2 className="orbit-title" style={{ fontSize: '1.15rem' }}>
              Text Dispatch Fallback
            </h2>
            <p className="orbit-subtitle">
              Submit a direct emergency report through the gateway if voice is unavailable.
            </p>

            <form onSubmit={handleManualSubmit}>
              <div className="orbit-field">
                <label className="orbit-label" htmlFor="caller-phone">
                  Callback Phone (E.164, optional)
                </label>
                <input
                  id="caller-phone"
                  className="orbit-input"
                  type="tel"
                  placeholder="+14155550100"
                  value={callerPhone}
                  onChange={(e) => setCallerPhone(e.target.value)}
                />
              </div>

              <div className="orbit-field">
                <label className="orbit-label" htmlFor="manual-transcript">
                  Emergency Details
                </label>
                <textarea
                  id="manual-transcript"
                  className="orbit-textarea"
                  rows={4}
                  required
                  placeholder="Describe location, injuries, or hazards..."
                  value={manualTranscript}
                  onChange={(e) => setManualTranscript(e.target.value)}
                />
              </div>

              <button type="submit" className="orbit-button" disabled={submittingManual}>
                {submittingManual ? 'Submitting...' : 'Submit Emergency Report'}
              </button>
            </form>

            {submittedIncident && (
              <div
                style={{
                  marginTop: '1rem',
                  padding: '0.85rem',
                  border: '1px solid var(--border)',
                  borderRadius: '6px',
                }}
              >
                <div className="orbit-mono" style={{ fontSize: '0.85rem' }}>
                  Incident Logged: {submittedIncident.incidentId}
                </div>
                <Link
                  to={
                    submittedIncident.trackingToken
                      ? `/track/${submittedIncident.incidentId}?token=${encodeURIComponent(submittedIncident.trackingToken)}`
                      : `/track/${submittedIncident.incidentId}`
                  }
                  style={{ display: 'inline-block', marginTop: '0.5rem', fontWeight: 600 }}
                >
                  Open Live Tracking →
                </Link>
              </div>
            )}
          </section>
        </div>
      </main>
    </div>
  );
}
