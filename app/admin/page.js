'use client';

import { useState, useEffect, useCallback, useRef } from 'react';
import { getSupabaseBrowser } from '@/lib/supabase-browser';
import TicketCard from '@/components/TicketCard';
import TicketDetail from '@/components/TicketDetail';
import Link from 'next/link';
import { useRouter } from 'next/navigation';
import dynamic from 'next/dynamic';
import styles from './page.module.css';

// Leaflet needs window — load it dynamically with SSR disabled
const IncidentMap = dynamic(() => import('@/components/IncidentMap'), {
  ssr: false,
  loading: () => (
    <div style={{
      height: '380px',
      background: 'var(--surface)',
      display: 'flex',
      alignItems: 'center',
      justifyContent: 'center',
      color: 'var(--ink-4)',
      fontFamily: 'DM Mono, monospace',
      fontSize: '0.75rem',
    }}>[ INITIALIZING GEOSPATIAL ENGINE... ]</div>
  ),
});

export default function AdminDashboard() {
  const router = useRouter();
  const [tickets, setTickets] = useState([]);
  const [responders, setResponders] = useState([]);
  const [selectedTicket, setSelectedTicket] = useState(null);
  const [statusFilter, setStatusFilter] = useState('all');
  const [loading, setLoading] = useState(true);
  const [authLoading, setAuthLoading] = useState(true);
  const [authorized, setAuthorized] = useState(false);
  const [lastUpdate, setLastUpdate] = useState(null);

  useEffect(() => {
    const checkAuth = async () => {
      try {
        const res = await fetch('/api/admin-auth/session', { cache: 'no-store' });
        const data = await res.json();
        if (!res.ok || !data.authenticated) {
          router.replace('/admin/login');
          return;
        }
        setAuthorized(true);
      } catch {
        router.replace('/admin/login');
      } finally {
        setAuthLoading(false);
      }
    };

    checkAuth();
  }, [router]);

  // Fetch tickets
  const fetchTickets = useCallback(async () => {
    try {
      const params = new URLSearchParams();
      // We always fetch all for the stats, but filter the list in render
      const res = await fetch(`/api/tickets`);
      const data = await res.json();
      setTickets(data.tickets || []);
      setLastUpdate(new Date());
    } catch (e) {
      console.error('Failed to fetch tickets:', e);
    }
  }, []);

  // Fetch responders
  const fetchResponders = useCallback(async () => {
    try {
      const res = await fetch('/api/responders');
      const data = await res.json();
      setResponders((data.responders || []).filter(r => r.status !== 'off-duty'));
    } catch (e) {
      console.error('Failed to fetch responders:', e);
    }
  }, []);

  useEffect(() => {
    if (!authorized) return;

    const init = async () => {
      setLoading(true);
      await Promise.all([fetchTickets(), fetchResponders()]);
      setLoading(false);
    };
    init();
  }, [authorized, fetchTickets, fetchResponders]);

  // Set up Supabase Realtime subscription
  useEffect(() => {
    if (!authorized) return;

    const supabase = getSupabaseBrowser();
    if (!supabase) {
      const interval = setInterval(() => {
        fetchTickets();
        fetchResponders();
      }, 5000);
      return () => clearInterval(interval);
    }

    const ticketsChannel = supabase
      .channel('tickets-changes')
      .on('postgres_changes', { event: '*', schema: 'public', table: 'tickets' }, (payload) => {
        fetchTickets(); // Simpler to refetch for stats
      })
      .subscribe();

    const respondersChannel = supabase
      .channel('responders-changes')
      .on('postgres_changes', { event: '*', schema: 'public', table: 'responders' }, (payload) => {
        fetchResponders();
      })
      .subscribe();

    return () => {
      supabase.removeChannel(ticketsChannel);
      supabase.removeChannel(respondersChannel);
    };
  }, [authorized, fetchTickets, fetchResponders]);

  const stats = {
    total: tickets.length,
    pending: tickets.filter(t => t.status === 'ai_analyzed' || t.status === 'new').length,
    critical: tickets.filter(t => t.ai_severity === 'critical').length,
    responders: responders.length,
    resolved: tickets.filter(t => t.status === 'resolved').length,
  };

  const statusOptions = [
    { value: 'all', label: 'ALL LOGS' },
    { value: 'ai_analyzed', label: 'REVIEW' },
    { value: 'approved', label: 'APPROVED' },
    { value: 'dispatched', label: 'ACTIVE' },
    { value: 'resolved', label: 'RESOLVED' },
  ];

  const filteredTickets = tickets.filter(t => 
    statusFilter === 'all' ? true : t.status === statusFilter
  );

  const createDemoTicket = async () => {
    try {
      await fetch('/api/vapi-webhook', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          transcript: "Operator: 911, what's your emergency?\nCaller: I'm calling about a structural fire. There's heavy smoke coming from the second floor of the apartment building on Harrison Street. People are evacuating now.\nOperator: Is anyone trapped inside?\nCaller: I don't think so, but the fire is spreading fast.\nOperator: Units are being dispatched now. Stay clear of the building.",
          caller_phone: '+1 (555) 911-0012',
          caller_location: { lat: 34.0522, lng: -118.2437 },
        }),
      });
      fetchTickets();
    } catch (e) {
      console.error('Demo ticket error:', e);
    }
  };

  const handleLogout = async () => {
    try {
      await fetch('/api/admin-auth/logout', { method: 'POST' });
    } finally {
      router.replace('/admin/login');
    }
  };

  if (authLoading || !authorized) {
    return (
      <div className={styles.page}>
        <div className={styles.authLoading}>Authorizing admin access...</div>
      </div>
    );
  }

  return (
    <div className={styles.page}>
      <header className={styles.header}>
        <div className={styles.headerLeft}>
          <Link href="/" className={styles.backLink}>
            <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="3">
              <path d="M19 12H5M12 19l-7-7 7-7" />
            </svg>
          </Link>
          <Link href="/" className={styles.logo}>
            <span>COMMAND</span>
            <span className={styles.logoDivider}>/</span>
            <span className={styles.logoSub}>ORBIT DISPATCH</span>
          </Link>
        </div>
        <div className={styles.headerRight}>
          <button className={styles.logoutBtn} onClick={handleLogout}>Logout</button>
          {lastUpdate && (
            <span className={styles.lastUpdate}>
              SYNC_OK t={lastUpdate.toLocaleTimeString([], { hour12: false })}
            </span>
          )}
          <div className={styles.liveIndicator}>
            <span className={styles.liveDot} />
            LIVE_SYSTEM_STATUS
          </div>
        </div>
      </header>

      <main className={styles.mainGrid}>
        {/* Sidebar: Tactical Stats & Simulation */}
        <aside className={styles.sidebar}>
          <div className={styles.sidebarSection}>
            <h3 className="section-header">System Metrics</h3>
            <div className={styles.statsStack}>
              <div className={styles.statCard}>
                <span className="data-label">ACTIVE_LOGS</span>
                <span className={styles.statValue}>{stats.total}</span>
              </div>
              <div className={styles.statCard}>
                <span className="data-label">AWAITING_REVIEW</span>
                <span className={styles.statValue}>{stats.pending}</span>
              </div>
              <div className={styles.statCard}>
                <span className="data-label">PRIORITY_ALPHA</span>
                <span className={styles.statValue}>{stats.critical}</span>
              </div>
              <div className={styles.statCard}>
                <span className="data-label">UNITS_ON_MISSION</span>
                <span className={styles.statValue}>{stats.responders}</span>
              </div>
            </div>
          </div>

          <div className={styles.simBox}>
            <h4 className="section-header">Sim Engine</h4>
            <button className="btn-primary" onClick={createDemoTicket}>
              Initialize Test Data
            </button>
            <p className={styles.simTip}>Inject synthetic emergency traffic for system calibration.</p>
          </div>
        </aside>

        {/* Content Area: Map & Ticket Log */}
        <section className={styles.contentArea}>
          <div className={styles.mapWrapper}>
            <IncidentMap tickets={tickets} responders={responders} onTicketClick={setSelectedTicket} height="440px" />
          </div>

          <div className={styles.feedWrapper}>
            <div className={styles.feedHeader}>
              <h2 className={styles.feedTitle}>Incident Stream</h2>
              <div className={styles.filters}>
                {statusOptions.map(opt => (
                  <button
                    key={opt.value}
                    className={`${styles.filterBtn} ${statusFilter === opt.value ? styles.filterActive : ''}`}
                    onClick={() => setStatusFilter(opt.value)}
                  >
                    {opt.label}
                    <span className={styles.filterCount}>
                      [{tickets.filter(t => opt.value === 'all' || t.status === opt.value).length}]
                    </span>
                  </button>
                ))}
              </div>
            </div>

            <div className={styles.ticketList}>
              {loading ? (
                <div className={styles.emptyState}>
                  <div className={styles.spinner} />
                  <p>STREAMING DATA...</p>
                </div>
              ) : filteredTickets.length === 0 ? (
                <div className={styles.emptyState}>
                  <div className={styles.emptyIcon}>⬡</div>
                  <h3 className={styles.emptyTitle}>Log Segment Empty</h3>
                  <p style={{ fontSize: '0.8rem', color: 'var(--ink-4)' }}>Waiting for active incoming traffic.</p>
                </div>
              ) : (
                <div className={styles.ticketGrid}>
                  {filteredTickets.map(ticket => (
                    <TicketCard
                      key={ticket.id}
                      ticket={ticket}
                      onClick={setSelectedTicket}
                    />
                  ))}
                </div>
              )}
            </div>
          </div>
        </section>
      </main>

      {/* Ticket Detail Modal */}
      {selectedTicket && (
        <TicketDetail
          ticket={selectedTicket}
          onClose={() => setSelectedTicket(null)}
          onAction={(action, updatedTicket) => {
            setTickets(prev => prev.map(t => t.id === updatedTicket.id ? updatedTicket : t));
            setSelectedTicket(updatedTicket);
          }}
        />
      )}
    </div>
  );
}
