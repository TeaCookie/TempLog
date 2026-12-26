import React from 'react';
import { PushProof } from '../push/PushProof';
import { SecurityActivity } from '../security/SecurityActivity';
import { AdminLayouts } from './AdminLayouts';
import { AdminReadings } from './AdminReadings';
import { HistoryGraph } from './HistoryGraph';
import { ManagerRecorders } from './ManagerRecorders';
import { ReadingForm } from './ReadingForm';
import { useSharedSessions } from './shared-sessions';

const MANAGER_PAGES = [
  { id: 'sessions', label: 'Sessions' },
  { id: 'live-session', label: 'Live session' },
  { id: 'history', label: 'History graph' },
  { id: 'layouts', label: 'Layouts' },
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
 * refresh or back button stays on the same tool. The key vault and lock
 * action are owned by AdminKeySetup and handed in through these props;
 * unit types live inside layout versions (#168), so sessions/history
 * read limits from the shared layouts instead of a separate config.
 */
export function ManagerDashboard(props: {
  privateKeyPem: string;
  managerIdentityId?: string;
  /** Issue #188: designated-owner flag forwarded to owner-only controls in AdminReadings. */
  isOwner?: boolean;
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
            isOwner={props.isOwner}
            sharedSessions={sharedSessions}
          />
        )}
        {page === 'live-session' && (
          <div className="page-narrow">
            <ReadingForm requireKeyVerification />
          </div>
        )}
        {page === 'history' && (
          <HistoryGraph privateKeyPem={props.privateKeyPem} managerIdentityId={props.managerIdentityId} sharedSessions={sharedSessions} />
        )}
        {page === 'layouts' && (
          <AdminLayouts
            privateKeyPem={props.privateKeyPem}
            managerIdentityId={props.managerIdentityId}
            onSaved={() => { void sharedSessions.refresh(); }}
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
