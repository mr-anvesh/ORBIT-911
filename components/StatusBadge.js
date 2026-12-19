'use client';

'use client';

export default function StatusBadge({ status }) {
  const statusConfig = {
    new: { label: 'NEW_LOG', color: 'var(--red)' },
    ai_analyzed: { label: 'ANALYZED', color: 'var(--ink)' },
    approved: { label: 'AUTHORIZED', color: 'var(--ink)' },
    dispatched: { label: 'DEPLOYED', color: 'var(--severity-low)' },
    resolved: { label: 'RESOLVED', color: 'var(--ink-4)' },
    rejected: { label: 'DISCARDED', color: 'var(--red)' },
  };

  const config = statusConfig[status] || { label: status?.toUpperCase() || 'UNKNOWN', color: 'var(--ink-4)' };

  return (
    <span
      style={{
        display: 'inline-flex',
        alignItems: 'center',
        gap: '8px',
        padding: '3px 10px',
        borderRadius: 'var(--r-sm)',
        fontSize: '0.6rem',
        fontWeight: 800,
        fontFamily: 'DM Mono, monospace',
        letterSpacing: '0.04em',
        background: 'var(--white-pure)',
        color: 'var(--ink)',
        border: `1px solid var(--border-default)`,
        boxShadow: 'none'
      }}
    >
      <span
        style={{
          width: '6px',
          height: '6px',
          borderRadius: '50%',
          background: config.color,
          animation: status === 'new' ? 'pulse-soft 2s infinite' : 'none',
        }}
      />
      {config.label}
    </span>
  );
}
