import React from 'react';
import { getApiToken } from '../auth';

type DeviceRegistration = {
  id: string;
  accountUid: string;
  accountEmail: string | null;
  deviceId: string;
  smsAuthTime: string;
  status: 'active' | 'revoked' | 'expired';
  notificationStatus: 'pending' | 'sent' | 'failed' | 'not-configured';
  notificationError: string | null;
  createdAt: string;
  userAgent: string | null;
  approxLocation: string | null;
};

type SecurityEvent = {
  id: string;
  actorEmail: string | null;
  targetId: string | null;
  action: string;
  outcome: string;
  eventClass: 'routine' | 'significant';
  createdAt: string;
};

const deviceIdKey = 'templog.device-id';

/**
 * Client-generated device ID persisted in local storage. The work computer
 * resets local state daily, so it presents a fresh ID each morning and is
 * treated as a fresh registration. Nothing here proves physical identity.
 */
export function getOrCreateDeviceId(): string {
  const existing = localStorage.getItem(deviceIdKey);
  if (existing) return existing;
  const created = crypto.randomUUID();
  localStorage.setItem(deviceIdKey, created);
  return created;
}

async function apiJson<T>(path: string, init?: RequestInit): Promise<T> {
  const token = await getApiToken();
  if (!token) throw new Error('Your sign-in has expired');
  const response = await fetch(path, {
    ...init,
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json', ...(init?.headers ?? {}) },
  });
  const body = await response.json().catch(() => ({} as Record<string, unknown>)) as { error?: string };
  if (!response.ok) throw new Error(body.error ?? 'Could not load security activity');
  return body as T;
}

export function SecurityActivity() {
  const [active, setActive] = React.useState<DeviceRegistration[]>([]);
  const [historical, setHistorical] = React.useState<DeviceRegistration[]>([]);
  const [events, setEvents] = React.useState<SecurityEvent[]>([]);
  const [status, setStatus] = React.useState('');
  const [loading, setLoading] = React.useState(true);

  const load = React.useCallback(async () => {
    const [devices, activity] = await Promise.all([
      apiJson<{ activeRegistrations: DeviceRegistration[]; historicalRegistrations: DeviceRegistration[] }>('/api/devices'),
      apiJson<{ events: SecurityEvent[] }>('/api/security-events'),
    ]);
    setActive(devices.activeRegistrations);
    setHistorical(devices.historicalRegistrations);
    setEvents(activity.events);
  }, []);

  React.useEffect(() => {
    let cancelled = false;
    void (async () => {
      try {
        // Register (or refresh) this browser's device for today. The server
        // binds today's SMS auth time to this device ID; a new day or a fresh
        // browser profile creates a new registration and an email is sent.
        const registration = await apiJson<{ emailNotification: string | null }>('/api/devices/register', {
          method: 'POST',
          body: JSON.stringify({ deviceId: getOrCreateDeviceId() }),
        }).catch((error: unknown) => {
          if (!cancelled) {
            setStatus(error instanceof Error ? error.message : 'Could not register this device');
          }
          return null;
        });
        if (registration?.emailNotification === 'failed' || registration?.emailNotification === 'not-configured') {
          if (!cancelled) setStatus('This device was registered, but the registration email could not be delivered. The registration is listed below.');
        }
        await load();
      } catch (error) {
        if (!cancelled) setStatus(error instanceof Error ? error.message : 'Could not load security activity');
      } finally {
        if (!cancelled) setLoading(false);
      }
    })();
    return () => { cancelled = true; };
  }, [load]);

  async function revoke(id: string) {
    setStatus('');
    try {
      await apiJson(`/api/devices/${id}/revoke`, { method: 'POST' });
      setStatus('Device registration revoked. That device must sign in with SMS again to register.');
      await load();
    } catch (error) {
      setStatus(error instanceof Error ? error.message : 'Could not revoke this device registration');
    }
  }

  const renderRegistration = (registration: DeviceRegistration, showRevoke: boolean) => (
    <li key={registration.id}>
      <span>
        {registration.accountEmail ?? registration.accountUid} — {registration.status} — registered{' '}
        {new Date(registration.createdAt).toLocaleString()}
        {registration.userAgent ? ` — ${registration.userAgent}` : ''}
        {registration.approxLocation ? ` — approx. ${registration.approxLocation}` : ''}
      </span>
      {registration.notificationStatus === 'failed' || registration.notificationStatus === 'not-configured' ? (
        <span> — registration email {registration.notificationStatus}</span>
      ) : null}
      {showRevoke && (
        <button type="button" onClick={() => void revoke(registration.id)}>Revoke registration</button>
      )}
    </li>
  );

  return (
    <section className="panel security-activity" aria-label="Device registrations and security activity" id="security-activity">
      <h3>Devices and security activity</h3>
      {status && <p role="status">{status}</p>}
      {loading ? <p>Loading device registrations…</p> : (
        <>
          <section aria-label="Active device registrations">
            <h4>Active device registrations</h4>
            {active.length === 0 ? <p>No active registrations.</p> : (
              <ul>{active.map((registration) => renderRegistration(registration, true))}</ul>
            )}
          </section>
          <section aria-label="Historical device registrations">
            <h4>Expired and revoked registrations</h4>
            {historical.length === 0 ? <p>No historical registrations.</p> : (
              <ul>{historical.map((registration) => renderRegistration(registration, false))}</ul>
            )}
          </section>
          <section aria-label="Security activity history">
            <h4>Security activity history</h4>
            {events.length === 0 ? <p>No security activity recorded.</p> : (
              <ul>
                {events.map((event) => (
                  <li key={event.id}>
                    {new Date(event.createdAt).toLocaleString()} — {event.action} ({event.outcome},{' '}
                    {event.eventClass}){event.actorEmail ? ` — actor ${event.actorEmail}` : ''}
                    {event.targetId ? ` — target ${event.targetId}` : ''}
                  </li>
                ))}
              </ul>
            )}
          </section>
        </>
      )}
    </section>
  );
}
