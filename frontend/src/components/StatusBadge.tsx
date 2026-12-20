import type { IncidentStatus } from '../api/schemas';

export interface StatusBadgeProps {
  readonly status: IncidentStatus;
}

interface StatusPresentation {
  readonly label: string;
  readonly dotColor: string;
  readonly pulse?: boolean;
}

export const INCIDENT_STATUS_PRESENTATION: Record<IncidentStatus, StatusPresentation> = {
  new: { label: 'NEW_LOG', dotColor: '#dc2626', pulse: true },
  ai_analyzed: { label: 'ANALYZED', dotColor: '#18181b' },
  approved: { label: 'AUTHORIZED', dotColor: '#2563eb' },
  dispatched: { label: 'DEPLOYED', dotColor: '#16a34a' },
  resolved: { label: 'RESOLVED', dotColor: '#71717a' },
  rejected: { label: 'DISCARDED', dotColor: '#9333ea' },
};

export function StatusBadge({ status }: StatusBadgeProps) {
  const presentation = INCIDENT_STATUS_PRESENTATION[status];

  return (
    <span className="orbit-status-badge" data-status={status}>
      <span
        className={
          presentation.pulse ? 'orbit-status-dot orbit-status-dot--pulse' : 'orbit-status-dot'
        }
        style={{ backgroundColor: presentation.dotColor }}
      />
      <span>{presentation.label}</span>
    </span>
  );
}
