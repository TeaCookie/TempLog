import React from 'react';
import { getApiToken } from '../auth';
import {
  createDoorId,
  createHousingId,
  layoutHistoryErrors,
  type Door,
  type Housing,
  type LayoutVersion,
} from './layouts';
import {
  fetchDecryptedLayouts,
  saveEncryptedLayout,
  type LayoutApi,
} from './layout-store';

/**
 * Admin layout editor (issue #28). Managers define housings and doors
 * privately here; door and housing IDs are permanent and generated when
 * a door or housing is first added. Saving always creates a new
 * immutable, effective-dated version encrypted for every current
 * manager — to renumber a door, copy the latest version, change its row
 * number here, choose a new effective date, and save. Earlier versions
 * stay stored, so older sessions keep resolving to the same door.
 * Nothing in this form is sent to recorders or stored in plaintext.
 */

type DraftDoor = Door & { row: string };
type Draft = {
  effectiveFrom: string;
  housings: Housing[];
  doors: DraftDoor[];
};

function localDateTimeValue(date: Date): string {
  const local = new Date(date.getTime() - date.getTimezoneOffset() * 60_000);
  return local.toISOString().slice(0, 16);
}

function draftFromLayout(layout: LayoutVersion): Draft {
  const rowByDoor = new Map(layout.rowToDoor.map(mapping => [mapping.doorId, mapping.row]));
  return {
    effectiveFrom: localDateTimeValue(new Date()),
    housings: layout.housings.map(housing => ({ ...housing })),
    doors: layout.doors.map(door => ({
      ...door,
      row: rowByDoor.has(door.doorId) ? String(rowByDoor.get(door.doorId)) : '',
    })),
  };
}

function blankDraft(): Draft {
  const housingId = createHousingId();
  return {
    effectiveFrom: localDateTimeValue(new Date()),
    housings: [{ housingId, label: '' }],
    doors: [{ doorId: createDoorId(), label: '', housingId, row: '1' }],
  };
}

export function AdminLayouts({
  privateKeyPem,
  managerIdentityId,
}: {
  privateKeyPem: string;
  managerIdentityId?: string;
}) {
  const [layouts, setLayouts] = React.useState<LayoutVersion[]>([]);
  const [draft, setDraft] = React.useState<Draft>(() => blankDraft());
  const [status, setStatus] = React.useState('');
  const [busy, setBusy] = React.useState(false);

  async function makeApi(): Promise<LayoutApi> {
    const token = await getApiToken();
    if (!token) throw new Error('Your sign-in has expired.');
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

  async function loadLayouts() {
    setBusy(true);
    setStatus('');
    try {
      const api = await makeApi();
      const loaded = await fetchDecryptedLayouts(api, { privateKeyPem, managerIdentityId });
      setLayouts(loaded.layouts);
      setStatus(loaded.layouts.length === 0
        ? 'No layouts saved yet. Define housings and doors, then save the first version.'
        : `${loaded.layouts.length} layout version${loaded.layouts.length === 1 ? '' : 's'} loaded.`
          + (loaded.failed > 0 ? ` ${loaded.failed} could not be decrypted.` : ''));
    } catch (error) {
      setStatus(error instanceof Error ? error.message : 'Could not load layouts.');
    } finally { setBusy(false); }
  }

  React.useEffect(() => { void loadLayouts(); }, [privateKeyPem, managerIdentityId]);

  function startFromLatest() {
    const latest = layouts[layouts.length - 1];
    if (!latest) { setStatus('Save a first layout version before copying one.'); return; }
    setDraft(draftFromLayout(latest));
    setStatus(
      `Editing a copy of layout version ${latest.layoutVersion}. ` +
      'Keep door IDs unchanged; to renumber a door, change only its row number, choose a new effective date, and save.',
    );
  }

  async function saveLayout(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setBusy(true);
    setStatus('');
    try {
      const nextVersion = layouts.reduce((max, layout) => Math.max(max, layout.layoutVersion), 0) + 1;
      const candidate: LayoutVersion = {
        version: 1,
        layoutVersion: nextVersion,
        effectiveFrom: new Date(draft.effectiveFrom).toISOString(),
        housings: draft.housings,
        doors: draft.doors.map(({ row: _row, ...door }) => door),
        rowToDoor: draft.doors
          .filter(door => door.row.trim() !== '')
          .map(door => ({ row: Number(door.row), doorId: door.doorId })),
      };
      const historyErrors = layoutHistoryErrors([...layouts, candidate]);
      if (historyErrors.length) throw new Error(historyErrors.join(' '));
      const api = await makeApi();
      const publicKeys = await api.request<{
        managers?: Array<{ managerIdentityId: string; publicKeyPem: string; keyId?: string }>;
      }>('/api/readings/public-key');
      if (!publicKeys.managers?.length) throw new Error('No current manager keys are available.');
      const ack = await saveEncryptedLayout(api, candidate, publicKeys.managers);
      setDraft(draftFromLayout(candidate));
      await loadLayouts();
      setStatus(
        `Saved layout version ${candidate.layoutVersion} (stored version ${ack.layoutVersion}), ` +
        `effective from ${new Date(candidate.effectiveFrom).toLocaleString()}. ` +
        'It was encrypted for every manager and is never sent to recorders.',
      );
    } catch (error) {
      setStatus(error instanceof Error ? error.message : 'Could not save the layout.');
    } finally { setBusy(false); }
  }

  const latest = layouts[layouts.length - 1];

  return (
    <section className="admin-layouts" aria-labelledby="admin-layouts-title">
      <h2 id="admin-layouts-title">Door layouts</h2>
      <p>
        Map recorder row numbers to permanent doors and housings privately. Saving creates a new
        effective-dated version; renumbering a door keeps its permanent ID, so earlier readings
        stay on the correct door. Layouts are encrypted for managers only and never sent to
        recorders.
      </p>
      <p role="status">{status}</p>
      {layouts.length > 0 && (
        <ul>
          {layouts.map(layout => (
            <li key={layout.layoutVersion}>
              Version {layout.layoutVersion} · from {new Date(layout.effectiveFrom).toLocaleString()} ·{' '}
              {layout.housings.length} housing{layout.housings.length === 1 ? '' : 's'} ·{' '}
              {layout.doors.length} door{layout.doors.length === 1 ? '' : 's'} ·{' '}
              {layout.rowToDoor.length} mapped row{layout.rowToDoor.length === 1 ? '' : 's'}
            </li>
          ))}
        </ul>
      )}
      <div>
        <button type="button" disabled={busy} onClick={() => void loadLayouts()}>
          {busy ? 'Working…' : 'Reload layouts'}
        </button>{' '}
        {latest && (
          <button type="button" disabled={busy} onClick={startFromLatest}>
            Start new version from version {latest.layoutVersion}
          </button>
        )}
      </div>
      <form onSubmit={(event) => void saveLayout(event)}>
        <label>
          Effective from
          <input
            type="datetime-local"
            value={draft.effectiveFrom}
            onChange={event => setDraft(previous => ({ ...previous, effectiveFrom: event.target.value }))}
            required
          />
        </label>
        <h3>Housings</h3>
        {draft.housings.map((housing, index) => (
          <div key={housing.housingId}>
            <label>
              Housing label
              <input
                value={housing.label}
                onChange={event => setDraft(previous => ({
                  ...previous,
                  housings: previous.housings.map((item, itemIndex) =>
                    itemIndex === index ? { ...item, label: event.target.value } : item),
                }))}
                required
              />
            </label>{' '}
            <button
              type="button"
              disabled={draft.housings.length <= 1}
              onClick={() => setDraft(previous => ({ ...previous, housings: previous.housings.filter((_, itemIndex) => itemIndex !== index) }))}
            >
              Remove housing
            </button>
          </div>
        ))}
        <button
          type="button"
          onClick={() => setDraft(previous => ({
            ...previous,
            housings: [...previous.housings, { housingId: createHousingId(), label: '' }],
          }))}
        >
          Add housing
        </button>
        <h3>Doors</h3>
        {draft.doors.map((door, index) => (
          <div key={door.doorId}>
            <label>
              Door label
              <input
                value={door.label}
                onChange={event => setDraft(previous => ({
                  ...previous,
                  doors: previous.doors.map((item, itemIndex) =>
                    itemIndex === index ? { ...item, label: event.target.value } : item),
                }))}
                required
              />
            </label>{' '}
            <label>
              Housing
              <select
                value={door.housingId}
                onChange={event => setDraft(previous => ({
                  ...previous,
                  doors: previous.doors.map((item, itemIndex) =>
                    itemIndex === index ? { ...item, housingId: event.target.value } : item),
                }))}
                required
              >
                {draft.housings.map(housing => (
                  <option key={housing.housingId} value={housing.housingId}>
                    {housing.label || 'Unnamed housing'}
                  </option>
                ))}
              </select>
            </label>{' '}
            <label>
              Row number (blank = unmapped)
              <input
                type="number"
                min={1}
                max={50}
                step={1}
                value={door.row}
                onChange={event => setDraft(previous => ({
                  ...previous,
                  doors: previous.doors.map((item, itemIndex) =>
                    itemIndex === index ? { ...item, row: event.target.value } : item),
                }))}
              />
            </label>{' '}
            <button
              type="button"
              disabled={draft.doors.length <= 1}
              onClick={() => setDraft(previous => ({ ...previous, doors: previous.doors.filter((_, itemIndex) => itemIndex !== index) }))}
            >
              Remove door
            </button>
          </div>
        ))}
        <button
          type="button"
          onClick={() => setDraft(previous => ({
            ...previous,
            doors: [...previous.doors, {
              doorId: createDoorId(),
              label: '',
              housingId: previous.housings[0]?.housingId ?? '',
              row: '',
            }],
          }))}
        >
          Add door
        </button>
        <p>
          <button type="submit" disabled={busy}>
            {busy ? 'Saving…' : 'Save new layout version (encrypted, managers only)'}
          </button>
        </p>
      </form>
    </section>
  );
}
