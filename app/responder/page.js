'use client';

import { useState, useEffect, useRef, useCallback } from 'react';
import Link from 'next/link';
import styles from './page.module.css';

export default function ResponderDutyPage() {
  const [unitId, setUnitId] = useState('');
  const [serviceType, setServiceType] = useState('police');
  const [phoneNumber, setPhoneNumber] = useState('');
  const [isOnDuty, setIsOnDuty] = useState(false);
  const [location, setLocation] = useState(null);
  const [error, setError] = useState(null);
  const [status, setStatus] = useState('off-duty');
  const [assignedTicket, setAssignedTicket] = useState(null);
  const [eta, setEta] = useState(null);
  const watchId = useRef(null);

  const normalizePhoneNumber = (value) => {
    const trimmed = value.trim();
    if (trimmed.startsWith('+')) {
      return `+${trimmed.slice(1).replace(/\D/g, '')}`;
    }
    const digits = trimmed.replace(/\D/g, '');
    if (!digits) return '';
    if (digits.length === 10) return `+1${digits}`;
    return `+${digits}`;
  };

  // Check if this responder has been dispatched to a ticket
  const checkDispatchedTickets = useCallback(async () => {
    if (!unitId || !isOnDuty) return;
    try {
      const res = await fetch('/api/tickets?status=dispatched');
      const data = await res.json();
      const tickets = data.tickets || [];

      // Find a ticket where this unit is in the dispatch log
      const myTicket = tickets.find(t => {
        if (!t.dispatch_log) return false;
        return t.dispatch_log.some(d => d.unit_id === unitId);
      });

      if (myTicket && myTicket.caller_location?.lat) {
        setAssignedTicket(myTicket);
        setStatus('dispatched');
        updateResponder('dispatched', location);

        // Get route from current location to incident
        if (location?.lat && location?.lng) {
          try {
            const routeRes = await fetch('/api/mappls', {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({
                action: 'getRoute',
                params: {
                  start: location,
                  end: myTicket.caller_location,
                },
              }),
            });
            const routeData = await routeRes.json();
            if (routeData.result?.duration !== undefined && routeData.result?.duration !== null) {
              const durMin = Math.ceil((routeData.result.duration || 0) / 60);
              setEta(`${durMin} min`);
            }
          } catch (err) {
            console.warn('Route fetch failed:', err);
          }
        }
      } else {
        setAssignedTicket(null);
        setEta(null);
        if (isOnDuty && status === 'dispatched') {
          setStatus('on-duty');
          updateResponder('on-duty', location);
        }
      }
    } catch (err) {
      console.warn('Failed to check dispatched tickets:', err);
    }
  }, [unitId, isOnDuty, location, status]);

  // Poll for dispatch assignments
  useEffect(() => {
    if (!isOnDuty) return;
    const kickoff = setTimeout(() => {
      checkDispatchedTickets();
    }, 0);
    const interval = setInterval(checkDispatchedTickets, 10000);
    return () => {
      clearTimeout(kickoff);
      clearInterval(interval);
    };
  }, [isOnDuty, checkDispatchedTickets]);

  const toggleDuty = async () => {
    if (isOnDuty) {
      // Go Off-Duty
      if (watchId.current) {
        navigator.geolocation.clearWatch(watchId.current);
        watchId.current = null;
      }
      setIsOnDuty(false);
      setStatus('off-duty');
      setAssignedTicket(null);
      setEta(null);
      updateResponder('off-duty', location);
    } else {
      // Go On-Duty
      if (!unitId) {
        setError('Please enter a Unit ID');
        return;
      }

      const normalizedPhone = normalizePhoneNumber(phoneNumber);
      if (!/^\+[1-9]\d{7,14}$/.test(normalizedPhone)) {
        setError('Please enter a valid phone number in international format (e.g. +15551234567).');
        return;
      }

      setPhoneNumber(normalizedPhone);
      setError(null);

      if (!navigator.geolocation) {
        setError('Geolocation is not supported by your browser');
        return;
      }

      // Geolocation requires a secure context (HTTPS) when not on localhost
      if (typeof window !== 'undefined' && window.location.protocol === 'http:' && window.location.hostname !== 'localhost' && window.location.hostname !== '127.0.0.1') {
        setError('Geolocation requires HTTPS when accessed over the network. Please use a secure URL.');
        setIsOnDuty(false);
        return;
      }

      setIsOnDuty(true);
      setStatus('on-duty');

      watchId.current = navigator.geolocation.watchPosition(
        (position) => {
          const newLoc = {
            lat: position.coords.latitude,
            lng: position.coords.longitude,
          };
          setLocation(newLoc);
          updateResponder('on-duty', newLoc);
        },
        (err) => {
          console.error('Geolocation error:', err);
          let msg = 'Unknown location error';
          if (err.code === 1) msg = 'Location permission denied. Please allow location access in your browser settings.';
          else if (err.code === 2) msg = 'Location unavailable. Check your GPS/network signal.';
          else if (err.code === 3) msg = 'Location request timed out.';

          setError(msg);
          setIsOnDuty(false);
          if (watchId.current) {
            navigator.geolocation.clearWatch(watchId.current);
            watchId.current = null;
          }
        },
        {
          enableHighAccuracy: true,
          timeout: 10000,
          maximumAge: 0
        }
      );
    }
  };

  const updateResponder = async (currentStatus, currentLoc) => {
    try {
      await fetch('/api/responders', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          unit_id: unitId,
          service_type: serviceType,
          phone_number: normalizePhoneNumber(phoneNumber),
          status: currentStatus,
          location: currentLoc,
        }),
      });
    } catch (e) {
      console.error('Failed to update responder status:', e);
    }
  };

  useEffect(() => {
    return () => {
      if (watchId.current) navigator.geolocation.clearWatch(watchId.current);
    };
  }, []);

  return (
    <div className={styles.page}>
      {/* Background Effects */}
      <div className={styles.bgGrid} />
      <div className={styles.bgGlow} />
      <div className={styles.bgGlow2} />

      <header className={styles.header}>
        <Link href="/" className={styles.logo}>
          ORBIT <span className={styles.logoDivider}>/</span> <span className={styles.logoSub}>RESPONDER_UNIT</span>
        </Link>
      </header>

      <main className={styles.main}>
        <div className={styles.container}>
          <div className={styles.card}>
            <div className={styles.cardHeader}>
              <h1 className={styles.title}>Deployment</h1>
              <p className={styles.subtitle}>
                Initialize your live tactical status and geospatial telemetry stream.
              </p>
            </div>

            <div className={styles.form}>
              <div className={styles.inputGroup}>
                <label>Unit Call Sign</label>
                <input
                  type="text"
                  placeholder="e.g. ALPHA-01"
                  value={unitId}
                  onChange={(e) => setUnitId(e.target.value)}
                  disabled={isOnDuty}
                  className={styles.input}
                />
              </div>

              <div className={styles.inputGroup}>
                <label>Tactical Division</label>
                <div className={styles.selectWrapper}>
                  <select
                    value={serviceType}
                    onChange={(e) => setServiceType(e.target.value)}
                    disabled={isOnDuty}
                    className={styles.select}
                  >
                    <option value="police">Police Dept</option>
                    <option value="fire">Fire & Rescue</option>
                    <option value="ambulance">Medical Services</option>
                  </select>
                </div>
              </div>

              <div className={styles.inputGroup}>
                <label>Dispatch Phone Number</label>
                <input
                  type="tel"
                  placeholder="e.g. +15551234567"
                  value={phoneNumber}
                  onChange={(e) => setPhoneNumber(e.target.value)}
                  disabled={isOnDuty}
                  className={styles.input}
                />
              </div>

              <button
                className={`${styles.dutyBtn} ${isOnDuty ? styles.offDuty : styles.onDuty}`}
                onClick={toggleDuty}
              >
                <span className={styles.btnIcon}>
                  {isOnDuty ? '⬡' : '⌬'}
                </span>
                <div className={styles.btnText}>
                  <span className={styles.btnLabel}>
                    {isOnDuty ? 'Terminate Log' : 'Initiate Log'}
                  </span>
                  <span className={styles.btnSubLabel}>
                    {isOnDuty ? 'Cease telemetry broadcast' : 'Broadcasting active GPS stream'}
                  </span>
                </div>
              </button>

              {error && <div className={styles.error}>{error}</div>}
            </div>

            {isOnDuty && (
              <div className={styles.statusPanel}>
                <div className={styles.statusLine}>
                  <span className={styles.dot} />
                  {status === 'dispatched' ? 'DISPATCHED_TO_INCIDENT' : 'TELEMETRY_STREAM_ACTIVE'}
                </div>
                {location && (
                  <div className={styles.coords}>
                    {location.lat.toFixed(5)}, {location.lng.toFixed(5)}
                  </div>
                )}
                {eta && (
                  <div style={{ fontFamily: 'DM Mono, monospace', fontSize: '0.8rem', color: 'var(--severity-critical, #e53e3e)', fontWeight: 800, marginTop: '8px' }}>
                    ETA: {eta}
                  </div>
                )}
              </div>
            )}

            {/* Shared tracking link — use the same public tracker as command center */}
            {assignedTicket && (
              <div style={{
                marginTop: '20px',
                padding: '16px',
                background: 'rgba(255,255,255,0.06)',
                border: '1px solid rgba(255,255,255,0.14)',
                borderRadius: 'var(--r-lg, 12px)',
              }}>
                <div style={{ fontFamily: 'DM Mono, monospace', fontSize: '0.62rem', color: 'var(--ink-3, #888)', letterSpacing: '0.06em', marginBottom: '8px' }}>
                  LIVE_TRACKING_LINK
                </div>
                <a
                  href={`/track/${assignedTicket.id}`}
                  target="_blank"
                  rel="noopener noreferrer"
                  style={{ fontFamily: 'DM Mono, monospace', fontSize: '0.8rem', color: 'var(--ink, #111)', textDecoration: 'underline', wordBreak: 'break-all' }}
                >
                  {typeof window !== 'undefined' ? `${window.location.origin}/track/${assignedTicket.id}` : `/track/${assignedTicket.id}`}
                </a>
              </div>
            )}

          </div>

          <div className={styles.footerNote}>
            Telemetry is restricted to active log sessions. Powered by Mappls MapmyIndia.
          </div>
        </div>
      </main>
    </div>
  );
}
