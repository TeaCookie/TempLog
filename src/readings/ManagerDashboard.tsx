import React from 'react';
import { PushProof } from '../push/PushProof';
import { SecurityActivity } from '../security/SecurityActivity';
import { AdminLayouts } from './AdminLayouts';
import { AdminReadings } from './AdminReadings';
import { HistoryGraph } from './HistoryGraph';
import { ManagerRecorders } from './ManagerRecorders';
import { UnitTypesAdmin } from './UnitTypesAdmin';
import type { UnitTypesConfig } from './unit-types';
import { useSharedSessions } from './shared-sessions';

const MANAGER_PAGES = [
  { id: 'sessions', label: 'Sessions' },
  { id: 'history', label: 'History graph' },
  { id: 'layouts', label: 'Layouts' },
  { id: 'unit-types', label: 'Unit types' },
  { id: 'recorders', label: 'Recorders' },
  { id: 'notifications', label: 'Notifications' },
  { id: 'key-security', label: 'Key & security' },
] as const;

type ManagerPageId = (typeof MANAGER_PAGES)[number]['id'];

function pageFromHash(): ManagerPageId {
  const id = window.location.hash.replace(/^#\/?/, '') as ManagerPageId;
  return MANAGER_PAGES.some(page => page.id === id) ? id : 'sessions';
}

/**
 * Manager shell (unlocked admin key required). Each tool lives on its own
 * page behind the left navigation instead of one stacked dashboard; the
 * page is mirrored in the URL hash (`#/sessions`, `#/layouts`, ...) so a
 * refresh or back button stays on the same tool. The key vault, unit-type
 * config state, and lock action are owned by AdminKeySetup and handed in
 * through these props.
 */
export function ManagerDashboard(props: {
  privateKeyPem: string;
  managerIdentityId?: string;
  unitTypesConfig: UnitTypesConfig | null;
  onUnitTypesConfigChange: (config: UnitTypesConfig | null) => void;
  onLock: () => void;
  keyPage: React.ReactNode;
  /** Issue #144: republish the signed manager directory after a key reset or manager delete. */
  onManagerDirectoryChanged?: () => Promise<void> | void;
}) {
  const [page, setPage] = React.useState<ManagerPageId>(() => pageFromHash());
  // One full-window decrypted dataset shared by the Sessions and
  // History tabs for the dashboard's lifetime (no re-pull on tab switch).
  const sharedSessions = useSharedSessions(props.privateKeyPem, props.managerIdentityId);

  React.useEffect(() => {
    const onHashChange = () => setPage(pageFromHash());
    window.addEventListener('hashchange', onHashChange);
    return () => window.removeEventListener('hashchange', onHashChange);
  }, []);

  return (
    <section className="manager-shell" aria-label="Manager dashboard">
      <nav className="manager-nav" aria-label="Manager pages">
        <p className="manager-nav-title">Admin dashboard</p>
        <ul>
          {MANAGER_PAGES.map(item => (
            <li key={item.id}>
              <a
                href={`#/${item.id}`}
                aria-current={page === item.id ? 'page' : undefined}
                className={page === item.id ? 'is-current' : undefined}
                onClick={() => setPage(item.id)}
              >
                {item.label}
              </a>
            </li>
          ))}
        </ul>
        <button type="button" className="lock-button" onClick={props.onLock}>Lock admin key</button>
      </nav>
      <div className="manager-content">
        {page === 'sessions' && (
          <AdminReadings
            privateKeyPem={props.privateKeyPem}
            managerIdentityId={props.managerIdentityId}
            unitTypesConfig={props.unitTypesConfig}
            sharedSessions={sharedSessions}
          />
        )}
        {page === 'history' && (
          <HistoryGraph privateKeyPem={props.privateKeyPem} managerIdentityId={props.managerIdentityId} unitTypesConfig={props.unitTypesConfig} sharedSessions={sharedSessions} />
        )}
        {page === 'layouts' && (
          <AdminLayouts privateKeyPem={props.privateKeyPem} managerIdentityId={props.managerIdentityId} />
        )}
        {page === 'unit-types' && (
          <UnitTypesAdmin
            privateKeyPem={props.privateKeyPem}
            managerIdentityId={props.managerIdentityId}
            onConfigChange={props.onUnitTypesConfigChange}
          />
        )}
        {page === 'recorders' && <ManagerRecorders onManagerDirectoryChanged={props.onManagerDirectoryChanged} />}
        {page === 'notifications' && <PushProof />}
        {page === 'key-security' && (
          <>
            <section className="panel key-security-panel" aria-label="Admin key and device security">
              <h2>Key &amp; security</h2>
              {props.keyPage}
            </section>
            <SecurityActivity />
          </>
        )}
      </div>
    </section>
  );
}
