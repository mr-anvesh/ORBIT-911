'use client';

import { useState, useEffect, useCallback } from 'react';
import { useParams } from 'next/navigation';
import dynamic from 'next/dynamic';

const IncidentMap = dynamic(() => import('@/components/IncidentMap'), {
  ssr: false,
  loading: () => (
    <div style={{
      height: '100%',
      background: '#0a0a0a',
      display: 'flex',
      alignItems: 'center',
      justifyContent: 'center',
      color: '#555',
      fontFamily: 'DM Mono, monospace',
      fontSize: '0.75rem',
    }}>[ INITIALIZING MAPPLS TRACKING... ]</div>
  ),
});

const serviceIcons = { police: '🚔', ambulance: '🚑', fire: '🚒', multiple: '🚨' };

export default function TrackingPage() {
  const params = useParams();
  const ticketId = params.ticketId;
  const [ticket, setTicket] = useState(null);
  const [responders, setResponders] = useState([]);
  const [routeGeometry, setRouteGeometry] = useState(null);
  const [responderLocation, setResponderLocation] = useState(null);
  const [eta, setEta] = useState(null);
  const [error, setError] = useState(null);
  const [loading, setLoading] = useState(true);

  const fetchTicket = useCallback(async () => {
    try {
      const res = await fetch(`/api/tickets/${ticketId}`);
      if (!res.ok) throw new Error('Ticket not found');
      const data = await res.json();
      setTicket(data.ticket);

      // Extract route geometry from dispatch data
      if (data.ticket?.dispatch_routes) {
        const firstRoute = Object.values(data.ticket.dispatch_routes)[0];
        if (firstRoute?.route_geometry) {
          setRouteGeometry(firstRoute.route_geometry);
          setEta(firstRoute.eta_display || null);
        }
      }
    } catch (err) {
      setError(err.message);
    } finally {
      setLoading(false);
    }
  }, [ticketId]);

  const fetchResponders = useCallback(async () => {
    try {
      const res = await fetch('/api/responders');
      const data = await res.json();
      const active = (data.responders || []).filter(r => r.status !== 'off-duty');
      setResponders(active);

      // Find the responder assigned to this ticket
      if (ticket?.dispatch_log) {
        const assignedUnitIds = ticket.dispatch_log
          .filter(d => d.unit_id)
          .map(d => d.unit_id);
        
        const assignedResponder = active.find(r => assignedUnitIds.includes(r.unit_id));
        if (assignedResponder?.location) {
          setResponderLocation(assignedResponder.location);

          // Re-calculate ETA if responder location changed
          if (ticket.caller_location?.lat && ticket.caller_location?.lng) {
            try {
              const routeRes = await fetch('/api/mappls', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({
                  action: 'getRoute',
                  params: {
                    start: assignedResponder.location,
                    end: ticket.caller_location,
                  },
                }),
              });
              const routeData = await routeRes.json();
              if (routeData.result?.geometry) {
                setRouteGeometry(routeData.result.geometry);
                const durMin = Math.ceil((routeData.result.duration || 0) / 60);
                setEta(`${durMin} min`);
              }
            } catch (err) {
              console.warn('Route update failed:', err);
            }
          }
        }
      }
    } catch (err) {
      console.warn('Failed to fetch responders:', err);
    }
  }, [ticket]);

  // Initial fetch
  useEffect(() => {
    fetchTicket();
  }, [fetchTicket]);

  // Poll for updates every 10 seconds
  useEffect(() => {
    if (!ticket) return;
    const interval = setInterval(() => {
      fetchTicket();
      fetchResponders();
    }, 10000);
    return () => clearInterval(interval);
  }, [ticket, fetchTicket, fetchResponders]);

  // Fetch responders once ticket is loaded
  useEffect(() => {
    if (ticket) fetchResponders();
  }, [ticket, fetchResponders]);

  if (loading) {
    return (
      <div style={pageStyle}>
        <div style={centerStyle}>
          <div style={{ fontFamily: 'DM Mono, monospace', fontSize: '0.8rem', color: '#888' }}>
            LOADING TRACKING DATA...
          </div>
        </div>
      </div>
    );
  }

  if (error || !ticket) {
    return (
      <div style={pageStyle}>
        <div style={centerStyle}>
          <div style={{ fontFamily: 'DM Mono, monospace', fontSize: '0.8rem', color: '#e53e3e' }}>
            {error || 'INCIDENT NOT FOUND'}
          </div>
        </div>
      </div>
    );
  }

  const serviceType = ticket.ai_classification || 'emergency';
  const assignedUnit = ticket.dispatch_log?.find(d => d.unit_id)?.unit_id;
  const hasSelectedUnit = Boolean(assignedUnit);
  const hasLiveRoute = ticket.status === 'dispatched' && hasSelectedUnit;

  return (
    <div style={pageStyle}>
      {hasLiveRoute ? (
        <div style={{ position: 'absolute', inset: 0, zIndex: 1 }}>
          <IncidentMap
            singleTicket={ticket}
            height="100vh"
            routeGeometry={routeGeometry}
            responderLocation={responderLocation}
          />
        </div>
      ) : (
        <div style={{ position: 'absolute', inset: 0, zIndex: 1, background: 'linear-gradient(145deg, #111 0%, #1b1b1b 45%, #0a0a0a 100%)', display: 'flex', alignItems: 'center', justifyContent: 'center', padding: '32px' }}>
          <div style={{ maxWidth: '540px', width: '100%', background: 'rgba(255,255,255,0.04)', border: '1px solid rgba(255,255,255,0.12)', borderRadius: '20px', padding: '28px 30px', backdropFilter: 'blur(16px)' }}>
            <div style={{ fontFamily: 'DM Mono, monospace', fontSize: '0.68rem', color: 'rgba(255,255,255,0.45)', letterSpacing: '0.08em', marginBottom: '12px' }}>
              TRACKING_STATUS
            </div>
            <div style={{ color: 'white', fontSize: '1.35rem', fontWeight: 800, marginBottom: '10px' }}>
              {ticket.status === 'dispatched' ? 'Connecting to assigned unit...' : 'Waiting for unit assignment'}
            </div>
            <div style={{ color: 'rgba(255,255,255,0.7)', fontSize: '0.95rem', lineHeight: 1.6 }}>
              {ticket.status === 'dispatched'
                ? 'The dispatch unit has been assigned, but live route telemetry has not reached the tracker yet.'
                : 'Command is reviewing the incident and will publish responder ETA here as soon as a unit is deployed.'}
            </div>
          </div>
        </div>
      )}

      {/* Top Bar */}
      <div style={{
        position: 'absolute',
        top: 0,
        left: 0,
        right: 0,
        zIndex: 100,
        background: 'linear-gradient(to bottom, rgba(0,0,0,0.85) 0%, rgba(0,0,0,0.4) 70%, transparent 100%)',
        padding: '20px 24px 40px',
      }}>
        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'flex-start' }}>
          <div>
            <div style={{
              fontFamily: 'DM Mono, monospace',
              fontSize: '0.6rem',
              color: 'rgba(255,255,255,0.5)',
              letterSpacing: '0.08em',
              marginBottom: '6px',
            }}>
              ORBIT_LIVE_TRACKING
            </div>
            <div style={{
              fontWeight: 800,
              fontSize: '1.1rem',
              color: 'white',
              letterSpacing: '-0.01em',
              display: 'flex',
              alignItems: 'center',
              gap: '8px',
            }}>
              <span>{serviceIcons[ticket.ai_classification] || '🚨'}</span>
              {serviceType.toUpperCase()} RESPONSE
            </div>
          </div>
          <div style={{
            display: 'flex',
            alignItems: 'center',
            gap: '6px',
            background: 'rgba(255,255,255,0.1)',
            backdropFilter: 'blur(12px)',
            padding: '6px 14px',
            borderRadius: '20px',
          }}>
            <span style={{
              width: '8px',
              height: '8px',
              borderRadius: '50%',
              background: ticket.status === 'dispatched' ? '#38a169' : '#e53e3e',
              animation: 'pulse 2s infinite',
            }} />
            <span style={{
              fontFamily: 'DM Mono, monospace',
              fontSize: '0.65rem',
              color: 'white',
              fontWeight: 600,
            }}>
              {ticket.status === 'dispatched' ? 'UNIT_EN_ROUTE' : ticket.status?.toUpperCase()}
            </span>
          </div>
        </div>
      </div>

      {/* Bottom Panel */}
      <div style={{
        position: 'absolute',
        bottom: 0,
        left: 0,
        right: 0,
        zIndex: 100,
        background: 'linear-gradient(to top, rgba(0,0,0,0.95) 0%, rgba(0,0,0,0.7) 70%, transparent 100%)',
        padding: '60px 24px 28px',
      }}>
        <div style={{
          display: 'grid',
          gridTemplateColumns: '1fr 1fr 1fr',
          gap: '16px',
          marginBottom: '20px',
        }}>
          <div>
            <div style={labelStyle}>ASSIGNED_UNIT</div>
            <div style={valueStyle}>{assignedUnit || 'DISPATCHING...'}</div>
          </div>
          <div style={{ textAlign: 'center' }}>
            <div style={labelStyle}>ETA</div>
            <div style={{ ...valueStyle, color: '#e53e3e', fontSize: '1.5rem' }}>
              {eta || '—'}
            </div>
          </div>
          <div style={{ textAlign: 'right' }}>
            <div style={labelStyle}>SEVERITY</div>
            <div style={{ ...valueStyle, color: ticket.ai_severity === 'critical' ? '#e53e3e' : '#dd6b20' }}>
              {(ticket.ai_severity || 'MEDIUM').toUpperCase()}
            </div>
          </div>
        </div>

        {ticket.caller_location?.address && (
          <div style={{
            background: 'rgba(255,255,255,0.08)',
            borderRadius: '12px',
            padding: '12px 16px',
            marginBottom: '12px',
          }}>
            <div style={labelStyle}>INCIDENT_LOCATION</div>
            <div style={{ color: 'white', fontSize: '0.85rem', fontWeight: 500, marginTop: '4px', lineHeight: 1.4 }}>
              {ticket.caller_location.address}
            </div>
          </div>
        )}

        <div style={{
          textAlign: 'center',
          fontFamily: 'DM Mono, monospace',
          fontSize: '0.6rem',
          color: 'rgba(255,255,255,0.3)',
          letterSpacing: '0.05em',
        }}>
          ORBIT × MAPPLS LIVE TRACKING · UPDATES EVERY 10S
        </div>
      </div>

      {/* Global pulse animation */}
      <style>{`
        @keyframes pulse {
          0%, 100% { opacity: 1; }
          50% { opacity: 0.4; }
        }
      `}</style>
    </div>
  );
}

const pageStyle = {
  position: 'relative',
  width: '100vw',
  height: '100vh',
  overflow: 'hidden',
  background: '#0a0a0a',
};

const centerStyle = {
  display: 'flex',
  alignItems: 'center',
  justifyContent: 'center',
  height: '100%',
};

const labelStyle = {
  fontFamily: 'DM Mono, monospace',
  fontSize: '0.6rem',
  color: 'rgba(255,255,255,0.5)',
  letterSpacing: '0.06em',
  fontWeight: 600,
};

const valueStyle = {
  fontFamily: 'DM Mono, monospace',
  fontSize: '1rem',
  fontWeight: 800,
  color: 'white',
  marginTop: '4px',
};
