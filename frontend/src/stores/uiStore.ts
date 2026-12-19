import { create } from 'zustand';
import type { WsConnectionState } from '../ws/client';

export interface UiState {
  readonly activeJurisdictionId: string | null;
  readonly selectedIncidentId: string | null;
  readonly wsConnectionState: WsConnectionState;
  readonly lastSyncError: string | null;
  setActiveJurisdictionId: (jurisdictionId: string | null) => void;
  setSelectedIncidentId: (incidentId: string | null) => void;
  setWsConnectionState: (state: WsConnectionState) => void;
  setLastSyncError: (error: string | null) => void;
  resetUiState: () => void;
}

type UiDataState = Pick<
  UiState,
  'activeJurisdictionId' | 'selectedIncidentId' | 'wsConnectionState' | 'lastSyncError'
>;

const INITIAL_UI_STATE: UiDataState = {
  activeJurisdictionId: null,
  selectedIncidentId: null,
  wsConnectionState: 'disconnected',
  lastSyncError: null,
};

export const useUiStore = create<UiState>((set) => ({
  ...INITIAL_UI_STATE,
  setActiveJurisdictionId: (jurisdictionId) => set({ activeJurisdictionId: jurisdictionId }),
  setSelectedIncidentId: (incidentId) => set({ selectedIncidentId: incidentId }),
  setWsConnectionState: (wsConnectionState) => set({ wsConnectionState }),
  setLastSyncError: (lastSyncError) => set({ lastSyncError }),
  resetUiState: () => set({ ...INITIAL_UI_STATE }),
}));
