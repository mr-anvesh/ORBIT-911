const TRACK_PREFIX = '/ws/track/';

export type WsRouteMatch =
  | { readonly kind: 'admin' }
  | { readonly kind: 'responder'; readonly unitId: string | undefined }
  | { readonly kind: 'tracking'; readonly incidentId: string };

/**
 * Matches an incoming HTTP upgrade request pathname and query parameters
 * against the realtime gateway's WebSocket endpoints.
 */
export function matchWsRoute(pathname: string, searchParams: URLSearchParams): WsRouteMatch | null {
  if (pathname === '/ws/admin') {
    return { kind: 'admin' };
  }

  if (pathname === '/ws/responder') {
    const rawUnitId = searchParams.get('unitId')?.trim();
    return {
      kind: 'responder',
      unitId: rawUnitId !== undefined && rawUnitId.length > 0 ? rawUnitId : undefined,
    };
  }

  if (pathname.startsWith(TRACK_PREFIX)) {
    const segment = pathname.slice(TRACK_PREFIX.length);
    if (segment.length === 0 || segment.includes('/')) {
      return null;
    }
    try {
      const incidentId = decodeURIComponent(segment);
      if (incidentId.length === 0 || incidentId.includes('/')) {
        return null;
      }
      return { kind: 'tracking', incidentId };
    } catch {
      return null;
    }
  }

  return null;
}
