'use client';

import { useState, useRef, useEffect, useCallback } from 'react';
import BarVisualizer from './ui/bar-visualizer';

export default function CallButton() {
  const [callStatus, setCallStatus] = useState('idle'); // idle, connecting, active, ended
  const [isMuted, setIsMuted] = useState(false);
  const [duration, setDuration] = useState(0);
  const [volumeLevel, setVolumeLevel] = useState(0);
  const [transcript, setTranscript] = useState([]);
  const [location, setLocation] = useState(null);
  const [submittedTicket, setSubmittedTicket] = useState(null);
  const [ticketPollingError, setTicketPollingError] = useState(null);
  const vapiRef = useRef(null);
  const timerRef = useRef(null);
  const hasSavedRef = useRef(false);

  // Request location on mount
  useEffect(() => {
    if (navigator.geolocation) {
      navigator.geolocation.getCurrentPosition(
        (pos) => setLocation({ lat: pos.coords.latitude, lng: pos.coords.longitude }),
        null,
        { enableHighAccuracy: true, timeout: 5000 }
      );
    }
  }, []);

  // Cleanup on unmount
  useEffect(() => {
    return () => {
      if (vapiRef.current) {
        try {
          vapiRef.current.stop();
        } catch (e) {
          // Ignore krisp/wasm disposal errors on unmount
        }
      }
      clearInterval(timerRef.current);
    };
  }, []);

  // Timer for call duration
  useEffect(() => {
    if (callStatus === 'active') {
      timerRef.current = setInterval(() => setDuration(d => d + 1), 1000);
    } else {
      clearInterval(timerRef.current);
      if (callStatus === 'idle') setDuration(0);
    }
  }, [callStatus]);

  const formatDuration = (seconds) => {
    const m = Math.floor(seconds / 60);
    const s = seconds % 60;
    return `${m.toString().padStart(2, '0')}:${s.toString().padStart(2, '0')}`;
  };

  const getPrimaryDispatchRoute = useCallback((ticket) => {
    if (!ticket?.dispatch_routes) return null;
    return Object.values(ticket.dispatch_routes)[0] || null;
  }, []);

  const getTrackingEtaText = useCallback((ticket) => {
    const route = getPrimaryDispatchRoute(ticket);
    if (route?.eta_display) return route.eta_display;
    if (route?.duration) return `${Math.max(1, Math.ceil(route.duration / 60))} min`;
    if (ticket?.status === 'dispatched') return 'Dispatching...';
    if (ticket?.status === 'approved') return 'Awaiting unit assignment';
    if (ticket?.status === 'ai_analyzed') return 'Pending admin dispatch';
    return null;
  }, [getPrimaryDispatchRoute]);

  const endCall = useCallback(() => {
    try {
      if (vapiRef.current) {
        vapiRef.current.stop();
        vapiRef.current = null;
      }
    } catch (e) {
      console.warn('Call termination notice:', e);
    }
    setCallStatus('ended');
  }, []);

  const startCall = useCallback(async () => {
    try {
      setCallStatus('connecting');
      setTranscript([]);
      setDuration(0);
      setSubmittedTicket(null);
      setTicketPollingError(null);
      hasSavedRef.current = false;

      // Simulating a more robust VAPI connection
      const publicKey = process.env.NEXT_PUBLIC_VAPI_PUBLIC_KEY;
      const assistantId = process.env.NEXT_PUBLIC_VAPI_ASSISTANT_ID;

      if (!publicKey || !assistantId) {
        // DEMO MODE FOR AESTHETICS AND FLOW
        setTimeout(() => setCallStatus('active'), 1200);
        setTimeout(() => setTranscript([{ role: 'assistant', text: "ORBIT_OPERATOR_01: Emergency. State your location and nature of distress." }]), 2400);
        setTimeout(() => setTranscript(prev => [...prev, { role: 'user', text: "Simulation active: This is a system test of the emergency dispatch link." }]), 4800);
        return;
      }

      const { default: Vapi } = await import('@vapi-ai/web');
      const vapi = new Vapi(publicKey, undefined, { avoidEval: true });
      vapiRef.current = vapi;

      vapi.on('call-start', () => setCallStatus('active'));
      vapi.on('volume-level', (level) => setVolumeLevel(level));
      vapi.on('message', (msg) => {
        if (msg.type === 'transcript') {
          setTranscript(prev => {
            const isSameRole = prev.length > 0 && prev[prev.length - 1].role === msg.role;
            if (isSameRole) {
              const updated = [...prev];
              updated[updated.length - 1] = { ...updated[updated.length - 1], text: msg.transcript };
              return updated;
            }
            return [...prev, { role: msg.role, text: msg.transcript }];
          });
        }
      });
      vapi.on('call-end', () => endCall());
      vapi.on('error', (e) => {
        console.error('Vapi terminal error:', e);
        endCall();
      });

      await vapi.start(assistantId, location ? {
        variableValues: {
          caller_latitude: location.lat.toString(),
          caller_longitude: location.lng.toString(),
        }
      } : {});

    } catch (e) {
      console.error('Call initialization failed:', e);
      setCallStatus('idle');
    }
  }, [endCall, location]);

  // Handle saving transcript when call ends
  useEffect(() => {
    if (callStatus === 'ended' && transcript.length > 0 && !hasSavedRef.current) {
      hasSavedRef.current = true;
      const text = transcript.map(t => `${t.role.toUpperCase()}: ${t.text}`).join('\n');
      fetch('/api/vapi-webhook', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ transcript: text, caller_location: location }),
      })
        .then(async (response) => {
          const payload = await response.json();
          if (!response.ok || !payload.ticket) {
            throw new Error(payload.details || payload.error || 'Failed to create tracking ticket');
          }
          setSubmittedTicket(payload.ticket);
          setTicketPollingError(null);
        })
        .catch(err => {
          console.error('Webhook failed:', err);
          setTicketPollingError(err.message || 'Unable to create tracking ticket');
        });
    }
  }, [callStatus, transcript, location]);

  useEffect(() => {
    if (!submittedTicket?.id) return;

    const shouldKeepPolling = ['new', 'ai_analyzed', 'approved', 'dispatched'].includes(submittedTicket.status);
    if (!shouldKeepPolling) return;

    const interval = setInterval(async () => {
      try {
        const response = await fetch(`/api/tickets/${submittedTicket.id}`);
        const payload = await response.json();
        if (!response.ok || !payload.ticket) {
          throw new Error(payload.error || 'Failed to refresh ticket');
        }
        setSubmittedTicket(payload.ticket);
        setTicketPollingError(null);
      } catch (error) {
        console.warn('Ticket polling failed:', error);
        setTicketPollingError(error.message || 'Unable to refresh tracking status');
      }
    }, 10000);

    return () => clearInterval(interval);
  }, [submittedTicket]);

  const toggleMute = () => {
    if (vapiRef.current) vapiRef.current.setMuted(!isMuted);
    setIsMuted(!isMuted);
  };

  const transcriptScrollRef = useRef(null);
  useEffect(() => {
    if (transcriptScrollRef.current) {
      transcriptScrollRef.current.scrollTo({ top: transcriptScrollRef.current.scrollHeight, behavior: 'smooth' });
    }
  }, [transcript]);

  const trackingUrl = submittedTicket?.id && typeof window !== 'undefined'
    ? `${window.location.origin}/track/${submittedTicket.id}`
    : null;
  const trackingEta = getTrackingEtaText(submittedTicket);
  const trackingUnit = submittedTicket?.dispatch_log?.find((entry) => entry.unit_id)?.unit_id || null;

  return (
    <div className="call-container" style={{ width: '100%', maxWidth: '380px' }}>
      {/* GPS Status — centered above button */}
      <div style={{ display: 'flex', justifyContent: 'center', width: '100%', marginBottom: '32px' }}>
        <div style={{ display: 'flex', alignItems: 'center', gap: '8px' }}>
          <div style={{ width: '6px', height: '6px', borderRadius: '50%', background: location ? 'var(--severity-low)' : 'var(--border-strong)', animation: location ? 'pulse-soft 2s infinite' : 'none', flexShrink: 0 }} />
          <span style={{ fontSize: '0.65rem', fontFamily: 'DM Mono', color: 'var(--ink-4)', letterSpacing: '0.1em' }}>
            {location ? 'COORDINATES_LOCKED' : 'GPS_ACQUIRING'}
          </span>
        </div>
      </div>

      {/* Call States — no wrapper circle */}
      <div style={{ display: 'flex', flexDirection: 'column', alignItems: 'center', width: '100%' }}>
        {callStatus === 'idle' && (
          <button
            onClick={startCall}
            style={{
              width: '200px', height: '200px', borderRadius: '50%', background: 'var(--white-pure)',
              border: '2px solid var(--red)', cursor: 'pointer', transition: 'all 0.3s ease',
              display: 'flex', flexDirection: 'column', alignItems: 'center', justifyContent: 'center', gap: '10px',
              boxShadow: '0 20px 48px -12px rgba(225, 29, 72, 0.18), var(--sh-md)'
            }}
            onMouseEnter={(e) => {
              e.currentTarget.style.transform = 'scale(1.04)';
              e.currentTarget.style.boxShadow = '0 28px 60px -12px rgba(225, 29, 72, 0.25), var(--sh-lg)';
            }}
            onMouseLeave={(e) => {
              e.currentTarget.style.transform = 'scale(1)';
              e.currentTarget.style.boxShadow = '0 20px 48px -12px rgba(225, 29, 72, 0.18), var(--sh-md)';
            }}
          >
            <svg width="44" height="44" viewBox="0 0 24 24" fill="none" stroke="var(--red)" strokeWidth="1.5">
              <path d="M22 16.92v3a2 2 0 0 1-2.18 2 19.79 19.79 0 0 1-8.63-3.07 19.5 19.5 0 0 1-6-6 19.79 19.79 0 0 1-3.07-8.67A2 2 0 0 1 4.11 2h3a2 2 0 0 1 2 1.72 12.84 12.84 0 0 0 .7 2.81 2 2 0 0 1-.45 2.11L8.09 9.91a16 16 0 0 0 6 6l1.27-1.27a2 2 0 0 1 2.11-.45 12.84 12.84 0 0 0 2.81.7A2 2 0 0 1 22 16.92z" />
            </svg>
            <span style={{ fontFamily: 'Syne', fontWeight: 800, fontSize: '0.8rem', color: 'var(--red)', letterSpacing: '0.06em' }}>INITIATE_911</span>
          </button>
        )}

        {callStatus === 'connecting' && (
          <div style={{ display: 'flex', flexDirection: 'column', alignItems: 'center', gap: '20px' }}>
            <div className="spinner" style={{ width: '48px', height: '48px', border: '3px solid var(--surface)', borderTopColor: 'var(--red)', borderRadius: '50%', animation: 'rotate-slow 1s linear infinite' }} />
            <p style={{ fontFamily: 'DM Mono', fontSize: '0.7rem', color: 'var(--red)', animation: 'pulse-soft 1.5s infinite' }}>ESTABLISHING_V_LINK...</p>
          </div>
        )}

        {callStatus === 'active' && (
          <div style={{ width: '100%', display: 'flex', flexDirection: 'column', alignItems: 'center', gap: '28px' }}>
            <div style={{ textAlign: 'center' }}>
              <div style={{ fontFamily: 'DM Mono', fontSize: '3.5rem', fontWeight: 400, color: 'var(--ink)', letterSpacing: '-0.05em', lineHeight: 1 }}>
                {formatDuration(duration)}
              </div>
              <p style={{ fontSize: '0.65rem', color: 'var(--ink-4)', fontFamily: 'DM Mono', marginTop: '8px', letterSpacing: '0.1em' }}>TACTICAL_OPERATOR_ONLINE</p>
            </div>

            <BarVisualizer volume={volumeLevel} isActive={true} />

            <div style={{ display: 'flex', gap: '24px' }}>
              <button onClick={toggleMute} style={{
                width: '56px', height: '56px', borderRadius: '50%', background: isMuted ? 'var(--red)' : 'var(--surface)',
                color: isMuted ? 'white' : 'var(--ink)', border: '1px solid var(--border-default)', cursor: 'pointer', display: 'flex', alignItems: 'center', justifyContent: 'center'
              }}>
                <svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2">
                  {isMuted ? (
                    <><line x1="1" y1="1" x2="23" y2="23" /><path d="M9 9v3a3 3 0 0 0 5.12 2.12M15 9.34V4a3 3 0 0 0-5.94-.6" /><path d="M17 16.95A7 7 0 0 1 5 12v-2m14 0v2c0 .27-.02.54-.05.8" /></>
                  ) : (
                    <><path d="M12 1a3 3 0 0 0-3 3v8a3 3 0 0 0 6 0V4a3 3 0 0 0-3-3z" /><path d="M19 10v2a7 7 0 0 1-14 0v-2" /><line x1="12" y1="19" x2="12" y2="23" /><line x1="8" y1="23" x2="16" y2="23" /></>
                  )}
                </svg>
              </button>
              <button onClick={endCall} style={{
                width: '56px', height: '56px', borderRadius: '50%', background: 'var(--red)', color: 'white',
                border: 'none', cursor: 'pointer', display: 'flex', alignItems: 'center', justifyContent: 'center',
                boxShadow: '0 8px 16px rgba(225, 29, 72, 0.3)'
              }}>
                <svg width="26" height="26" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2">
                  <path d="M10.68 13.31a16 16 0 0 0 3.41 2.6l1.27-1.27a2 2 0 0 1 2.11-.45 12.84 12.84 0 0 0 2.81.7 2 2 0 0 1 1.72 2v3a2 2 0 0 1-2.18 2 19.79 19.79 0 0 1-8.63-3.07 19.42 19.42 0 0 1-5.33-5.33A19.79 19.79 0 0 1 2.79 4.18 2 2 0 0 1 4.79 2h3a2 2 0 0 1 2 1.72 12.84 12.84 0 0 0 .7 2.81 2 2 0 0 1-.45 2.11z" />
                  <line x1="1" y1="1" x2="23" y2="23" />
                </svg>
              </button>
            </div>
          </div>
        )}

        {callStatus === 'ended' && (
          <div style={{ textAlign: 'center', padding: '24px 0' }}>
            <div style={{ width: '64px', height: '64px', borderRadius: '50%', background: 'rgba(5, 150, 105, 0.1)', display: 'flex', alignItems: 'center', justifyContent: 'center', margin: '0 auto 20px' }}>
              <svg width="32" height="32" viewBox="0 0 24 24" fill="none" stroke="var(--severity-low)" strokeWidth="2.5">
                <polyline points="20 6 9 17 4 12" />
              </svg>
            </div>
            <h3 style={{ fontFamily: 'Syne', fontSize: '1.25rem', fontWeight: 800, color: 'var(--ink)' }}>LOG_FILE_CLOSED</h3>
            <p style={{ fontSize: '0.8rem', color: 'var(--ink-4)', marginTop: '8px', lineHeight: 1.5 }}>
              Incident data transmitted to Command. {submittedTicket ? `Status: ${(submittedTicket.status || 'pending_review').toUpperCase()}.` : 'Creating your tracking record...'}
            </p>

            {submittedTicket && (
              <div style={{ marginTop: '18px', padding: '16px 18px', borderRadius: 'var(--r-lg)', background: 'var(--surface)', border: '1px solid var(--border-default)', textAlign: 'left' }}>
                <div style={{ display: 'flex', justifyContent: 'space-between', gap: '16px', alignItems: 'flex-start', marginBottom: '10px' }}>
                  <div>
                    <div style={{ fontFamily: 'DM Mono', fontSize: '0.62rem', color: 'var(--ink-4)', letterSpacing: '0.08em', marginBottom: '6px' }}>LIVE_TRACKING_LINK</div>
                    <div style={{ fontFamily: 'DM Mono', fontSize: '0.75rem', color: 'var(--ink)', wordBreak: 'break-all' }}>
                      {trackingUrl || `/track/${submittedTicket.id}`}
                    </div>
                  </div>
                  <div style={{ textAlign: 'right' }}>
                    <div style={{ fontFamily: 'DM Mono', fontSize: '0.72rem', color: 'var(--ink-4)' }}>ETA</div>
                    <div style={{ fontFamily: 'DM Mono', fontSize: '0.9rem', fontWeight: 800, color: 'var(--red)' }}>{trackingEta || '—'}</div>
                  </div>
                </div>

                {trackingUnit && (
                  <div style={{ fontFamily: 'DM Mono', fontSize: '0.68rem', color: 'var(--ink-3)', marginBottom: '10px' }}>
                    ASSIGNED_UNIT {trackingUnit}
                  </div>
                )}

                <a
                  href={trackingUrl || `/track/${submittedTicket.id}`}
                  target="_blank"
                  rel="noopener noreferrer"
                  style={{ display: 'inline-block', fontFamily: 'DM Mono', fontSize: '0.72rem', fontWeight: 700, color: 'var(--ink)', textDecoration: 'underline' }}
                >
                  Open live tracking
                </a>
              </div>
            )}

            {ticketPollingError && (
              <p style={{ fontSize: '0.75rem', color: 'var(--red)', marginTop: '12px', lineHeight: 1.5 }}>
                {ticketPollingError}
              </p>
            )}
            <button
              onClick={() => setCallStatus('idle')}
              className="btn-primary"
              style={{ marginTop: '24px', width: 'auto', padding: '10px 24px' }}
            >
              System Reset
            </button>
          </div>
        )}
      </div>

      {/* Dynamic Transcript Stream */}
      {transcript.length > 0 && (
        <div style={{ marginTop: '32px', borderTop: '1px solid var(--border-default)', paddingTop: '24px', animation: 'fade-slide-in 0.6s var(--t-spring) both' }}>
          <div style={{ display: 'flex', alignItems: 'center', gap: '8px', marginBottom: '16px' }}>
            <div style={{ width: '8px', height: '8px', borderRadius: '50%', background: 'var(--red)' }} />
            <h4 style={{ fontFamily: 'Syne', fontSize: '0.75rem', fontWeight: 800, textTransform: 'uppercase', letterSpacing: '0.1em', color: 'var(--ink)' }}>Live_Intelligence_Feed</h4>
          </div>
          <div
            ref={transcriptScrollRef}
            style={{
              maxHeight: '260px', overflowY: 'auto', display: 'flex', flexDirection: 'column', gap: '12px', paddingRight: '12px'
            }}
          >
            {transcript.map((msg, i) => (
              <div key={i} style={{
                alignSelf: msg.role === 'assistant' ? 'flex-start' : 'flex-end',
                maxWidth: '85%',
                padding: '12px 16px',
                background: msg.role === 'assistant' ? 'var(--surface)' : 'var(--ink)',
                color: msg.role === 'assistant' ? 'var(--ink)' : 'var(--white-pure)',
                borderRadius: 'var(--r-lg)',
                borderBottomLeftRadius: msg.role === 'assistant' ? '2px' : 'var(--r-lg)',
                borderBottomRightRadius: msg.role === 'user' ? '2px' : 'var(--r-lg)',
                fontSize: '0.85rem',
                lineHeight: 1.5,
                border: msg.role === 'assistant' ? '1px solid var(--border-default)' : 'none'
              }}>
                {msg.text}
              </div>
            ))}
          </div>
        </div>
      )}
    </div>
  );
}
