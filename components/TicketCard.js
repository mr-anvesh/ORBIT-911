'use client';

import StatusBadge from './StatusBadge';

const severityColors = {
  critical: 'var(--severity-critical)',
  high: 'var(--severity-high)',
  medium: 'var(--severity-medium)',
  low: 'var(--severity-low)',
};

const classificationIcons = {
  police: '🚔',
  ambulance: '🚑',
  fire: '🚒',
  multiple: '🚨',
};

export default function TicketCard({ ticket, onClick }) {
  const timeAgo = (dateStr) => {
    const diff = Date.now() - new Date(dateStr).getTime();
    const mins = Math.floor(diff / 60000);
    if (mins < 1) return 'JUST NOW';
    if (mins < 60) return `${mins}M AGO`;
    const hours = Math.floor(mins / 60);
    if (hours < 24) return `${hours}H AGO`;
    return `${Math.floor(hours / 24)}D AGO`;
  };

  const severityColor = severityColors[ticket.ai_severity] || 'var(--ink-4)';
  const icon = classificationIcons[ticket.ai_classification] || '📞';

  return (
    <div
      className="ticket-card"
      onClick={() => onClick(ticket)}
      style={{
        padding: '0',
        borderRadius: 'var(--r-md)',
        background: 'var(--white-pure)',
        border: '1px solid var(--border-default)',
        cursor: 'pointer',
        transition: 'all var(--t-default)',
        overflow: 'hidden',
        display: 'flex',
        flexDirection: 'column',
        position: 'relative',
        minHeight: '180px',
        boxShadow: 'none'
      }}
      onMouseEnter={(e) => {
        e.currentTarget.style.borderColor = 'var(--ink)';
        e.currentTarget.style.transform = 'translateY(-2px)';
      }}
      onMouseLeave={(e) => {
        e.currentTarget.style.borderColor = 'var(--border-default)';
        e.currentTarget.style.transform = 'translateY(0)';
      }}
    >
      {/* Top Header: Color-Coded by Severity */}
      <div style={{
        display: 'flex',
        justifyContent: 'space-between',
        alignItems: 'center',
        padding: '12px 20px',
        background: severityColor,
        color: 'var(--white-pure)',
        borderBottom: '1px solid rgba(255,255,255,0.1)'
      }}>
        <div style={{ display: 'flex', alignItems: 'center', gap: '12px' }}>
          <span style={{ 
            fontFamily: 'DM Mono, monospace', 
            fontSize: '0.65rem', 
            color: 'inherit',
            fontWeight: 600,
            letterSpacing: '0.04em'
          }}>
            LOG::{ticket.id?.slice(0, 6).toUpperCase()}
          </span>
          <span style={{ 
            fontFamily: 'DM Mono, monospace', 
            fontSize: '0.65rem', 
            color: 'rgba(255,255,255,0.7)',
            fontWeight: 500
          }}>
            {timeAgo(ticket.created_at)}
          </span>
        </div>
        <div style={{ 
          display: 'flex',
          alignItems: 'center',
          gap: '6px'
        }}>
           <span style={{ 
             fontSize: '0.6rem', 
             fontWeight: 700, 
             color: 'rgba(255,255,255,0.8)',
             letterSpacing: '0.05em',
             fontFamily: 'DM Mono'
           }}>REV_04</span>
        </div>
      </div>

      <div style={{ padding: '20px', flex: 1, display: 'flex', flexDirection: 'column' }}>
        <div style={{ display: 'flex', alignItems: 'center', gap: '14px', marginBottom: '12px' }}>
          <span style={{ fontSize: '1.5rem', filter: 'grayscale(0.2)' }}>{icon}</span>
          <div style={{ flex: 1 }}>
            <h3 style={{ 
              fontFamily: 'Syne, sans-serif', 
              fontSize: '1rem', 
              fontWeight: 800, 
              color: 'var(--ink)',
              letterSpacing: '-0.01em',
              lineHeight: 1.1
            }}>
              {ticket.ai_classification?.toUpperCase() || 'UNCATEGORIZED'}
            </h3>
            <p className="data-label" style={{ marginTop: '2px', opacity: 0.6 }}>
              {ticket.caller_phone || 'ANON_SOURCE'}
            </p>
          </div>
        </div>

        <p style={{
          fontSize: '0.875rem',
          color: 'var(--ink-2)',
          lineHeight: 1.55,
          margin: '0 0 20px 0',
          display: '-webkit-box',
          WebkitLineClamp: 2,
          WebkitBoxOrient: 'vertical',
          overflow: 'hidden',
          flex: 1
        }}>
          {ticket.ai_summary || 'Synchronizing tactical intelligence...'}
        </p>

        <div style={{ 
          display: 'flex', 
          justifyContent: 'space-between', 
          alignItems: 'center',
          marginTop: 'auto',
          paddingTop: '16px',
          borderTop: '1px solid var(--surface-2)'
        }}>
          <div style={{ display: 'flex', gap: '8px', alignItems: 'center' }}>
            <div style={{ 
              width: '8px', 
              height: '8px', 
              borderRadius: '50%', 
              background: severityColor 
            }} />
            <span style={{ 
              fontSize: '0.65rem', 
              fontWeight: 700, 
              color: 'var(--ink)', 
              fontFamily: 'DM Mono',
              textTransform: 'uppercase' 
            }}>
              {ticket.ai_severity || 'analyzing'}
            </span>
            <div style={{ height: '12px', width: '1px', background: 'var(--border-default)', margin: '0 4px' }} />
            <StatusBadge status={ticket.status} />
          </div>
          
          <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="var(--ink-4)" strokeWidth="2">
            <path d="M5 12h14M12 5l7 7-7 7" />
          </svg>
        </div>
      </div>
    </div>
  );
}
