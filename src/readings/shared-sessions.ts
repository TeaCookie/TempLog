// Shared decrypted-sessions store for the manager dashboard.
//
// One full-retention-window fetch + chunked decrypt serves both the
// Sessions tab and the History graph tab: the dashboard owns this hook
// for its whole lifetime, so switching tabs never re-pulls or
// re-decrypts. History range presets filter the loaded set locally;
// Refresh re-runs the fetch (already-decrypted payloads come from the
// cache, keyed by session id + snapshot version). Layouts load with
// the same refresh so section resolution and unit-type thresholds
// (#168: types live inside layout versions) stay in step with the
// sessions they annotate.
import React from 'react';
import { getApiToken } from '../auth';
import { decryptSession, type EncryptedSession } from './session-crypto';
import {
  DECRYPT_CHUNK_SIZE,
  decryptInChunks,
  graphSessionCacheKey,
  isSessionPayload,
} from './history-graph';
import { fetchDecryptedLayouts, type LayoutApi } from './layout-store';
import type { LayoutVersion } from './layouts';
import type { SessionPayload, VoidAnnotation } from './voiding';

export type SessionListRecord = {
  id: string; accountId: string; deviceId: string; hourSlot: string;
  recordingStatus: 'draft' | 'finalized'; syncStatus: 'pending' | 'complete'; snapshotVersion: number;
  envelope: EncryptedSession; uploadedAt: string; updatedAt: string;
  voids?: VoidAnnotation[];
};

export type LoadedSession = { record: SessionListRecord; payload: SessionPayload };

export type SharedRefreshResult = {
  sessions: LoadedSession[];
  layouts: LayoutVersion[];
  status: string;
};

export type SharedSessions = {
  loaded: LoadedSession[] | null;
  layouts: LayoutVersion[];
  loading: boolean;
  progress: { done: number; total: number } | null;
  status: string;
  refresh: () => Promise<SharedRefreshResult>;
  ensureLoaded: () => Promise<SharedRefreshResult>;
  updateRecordVoids: (sessionId: string, voids: VoidAnnotation[]) => void;
};

function makeLayoutApi(token: string): LayoutApi {
  return {
    async request<T>(path: string, init?: RequestInit): Promise<T> {
      const response = await fetch(path, {
        ...init,
        headers: { Authorization: 'Bearer ' + token, ...(init?.headers ?? {}) },
        cache: 'no-store',
      });
      const result = await response.json() as { error?: string };
      if (!response.ok) throw new Error(result.error ?? 'Request failed.');
      return result as T;
    },
  };
}

export function useSharedSessions(privateKeyPem: string, managerIdentityId?: string): SharedSessions {
  const [loaded, setLoaded] = React.useState<LoadedSession[] | null>(null);
  const [layouts, setLayouts] = React.useState<LayoutVersion[]>([]);
  const [loading, setLoading] = React.useState(false);
  const [progress, setProgress] = React.useState<{ done: number; total: number } | null>(null);
  const [status, setStatus] = React.useState('');
  const cacheRef = React.useRef(new Map<string, SessionPayload>());
  const loadedRef = React.useRef<LoadedSession[] | null>(null);
  const layoutsRef = React.useRef<LayoutVersion[]>([]);
  const inFlightRef = React.useRef<Promise<SharedRefreshResult> | null>(null);

  const refresh = React.useCallback((): Promise<SharedRefreshResult> => {
    if (inFlightRef.current) return inFlightRef.current;
    const run = (async (): Promise<SharedRefreshResult> => {
      setLoading(true);
      setStatus('');
      setProgress(null);
      try {
        const token = await getApiToken();
        if (!token) throw new Error('Your sign-in has expired.');
        // No client range: the server applies its retention window from
        // its own clock. A client-computed range collapses to empty
        // whenever browser and server clocks disagree (test clock, skew).
        const sessionsPath = managerIdentityId
          ? '/api/sessions?managerIdentityId=' + encodeURIComponent(managerIdentityId)
          : '/api/sessions';
        const response = await fetch(sessionsPath, {
          headers: { Authorization: 'Bearer ' + token },
          cache: 'no-store',
        });
        const result = await response.json() as { sessions?: SessionListRecord[]; error?: string };
        if (!response.ok || !Array.isArray(result.sessions)) throw new Error(result.error ?? 'Could not load encrypted sessions.');
        const records = result.sessions;
        const cache = cacheRef.current;
        const missing = records.filter(record => !cache.has(graphSessionCacheKey(record.id, record.snapshotVersion)));
        // Chunked decrypt with yields: a full retained window can be
        // ~2,160 sessions and must not freeze the page. Cached payloads
        // (tab switches, refreshes) are not re-decrypted.
        const decrypted = await decryptInChunks(missing, async record => {
          const payload = await decryptSession(
            record.envelope,
            privateKeyPem,
            managerIdentityId ? { managerIdentityId } : undefined,
          );
          return isSessionPayload(payload) && payload.hourSlot === record.hourSlot ? payload : null;
        }, {
          chunkSize: DECRYPT_CHUNK_SIZE,
          onProgress: (done, total) => setProgress({ done, total }),
        });
        decrypted.forEach((payload, index) => {
          if (payload) cache.set(graphSessionCacheKey(missing[index].id, missing[index].snapshotVersion), payload);
        });
        const ordered: LoadedSession[] = [];
        for (const record of records) {
          const payload = cache.get(graphSessionCacheKey(record.id, record.snapshotVersion));
          if (payload) ordered.push({ record, payload });
        }
        let layoutNote = '';
        let loadedLayouts = layoutsRef.current;
        try {
          const fetched = await fetchDecryptedLayouts(makeLayoutApi(token), { privateKeyPem, managerIdentityId });
          loadedLayouts = fetched.layouts;
          layoutsRef.current = loadedLayouts;
          setLayouts(loadedLayouts);
          if (fetched.failed > 0) {
            layoutNote = ' ' + fetched.failed + ' layout version(s) could not be decrypted.';
          }
        } catch {
          layoutNote = ' Layouts could not be loaded, so rows are shown by number only.';
        }
        const failed = records.length - ordered.length;
        const loadStatus = (records.length === 0
          ? 'No sessions stored yet.'
          : failed === 0
            ? `${ordered.length} encrypted session${ordered.length === 1 ? '' : 's'} decrypted.`
            : `${ordered.length} of ${records.length} sessions decrypted. ${failed} could not be decrypted; encrypted sessions remain stored.`) + layoutNote;
        loadedRef.current = ordered;
        setLoaded(ordered);
        setStatus(loadStatus);
        return { sessions: ordered, layouts: loadedLayouts, status: loadStatus };
      } catch (error) {
        const loadStatus = error instanceof Error ? error.message : 'Could not load sessions.';
        setStatus(loadStatus);
        return { sessions: loadedRef.current ?? [], layouts: layoutsRef.current, status: loadStatus };
      } finally {
        setLoading(false);
        setProgress(null);
        inFlightRef.current = null;
      }
    })();
    inFlightRef.current = run;
    return run;
  }, [privateKeyPem, managerIdentityId]);

  const ensureLoaded = React.useCallback(async (): Promise<SharedRefreshResult> => {
    if (loadedRef.current !== null) {
      return { sessions: loadedRef.current, layouts: layoutsRef.current, status: '' };
    }
    return refresh();
  }, [refresh]);

  const updateRecordVoids = React.useCallback((sessionId: string, voids: VoidAnnotation[]) => {
    setLoaded(previous => {
      if (!previous) return previous;
      const next = previous.map(item => (
        item.record.id === sessionId ? { ...item, record: { ...item.record, voids } } : item
      ));
      loadedRef.current = next;
      return next;
    });
  }, []);

  return { loaded, layouts, loading, progress, status, refresh, ensureLoaded, updateRecordVoids };
}
