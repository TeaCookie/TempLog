import React from 'react';
import { getApiToken } from '../auth';
import {
  guardedSaveInstant,
  layoutHistoryErrors,
  nextLayoutVersionNumber,
  type LayoutVersion,
} from './layouts';
import {
  fetchDecryptedLayouts,
  saveEncryptedLayout,
  type LayoutApi,
} from './layout-store';
import { parseLimitInput } from './unit-types';

/**
 * Combined layouts editor (issue #168, replacing the #28 door layouts
 * and the separate #29 unit-types page). Unit types are created/edited
 * at the top; sections (name + row range + unit type) below; one Save
 * button appends one new encrypted, effective-dated version (effective
 * at save time) for every current manager. The form opens prefilled
 * from the latest version, or blank for the first. Earlier versions
 * stay stored, so older sessions keep resolving to their era's
 * sections and limits. Nothing here is sent to recorders or stored in
 * plaintext, and there is no effective-date picker.
 */

type TypeForm = {
  key: string;
  id: string;
  name: string;
  tempMin: string;
  tempMax: string;
  productMin: string;
  productMax: string;
};

type SectionForm = {
  key: string;
  name: string;
  fromRow: string;
  toRow: string;
  unitTypeId: string;
};

type Draft = { types: TypeForm[]; sections: SectionForm[] };

function newTypeForm(partial: Partial<TypeForm> = {}): TypeForm {
  return {
    key: globalThis.crypto.randomUUID(),
    id: `type-${globalThis.crypto.randomUUID()}`,
    name: '',
    tempMin: '',
    tempMax: '',
    productMin: '',
    productMax: '',
    ...partial,
  };
}

function newSectionForm(unitTypeId: string, partial: Partial<SectionForm> = {}): SectionForm {
  return {
    key: globalThis.crypto.randomUUID(),
    name: '',
    fromRow: '',
    toRow: '',
    unitTypeId,
    ...partial,
  };
}

function draftFromLayout(layout: LayoutVersion): Draft {
  return {
    types: layout.unitTypes.map(type => ({
      key: globalThis.crypto.randomUUID(),
      id: type.id,
      name: type.name,
      tempMin: type.limits.temp.min === null ? '' : String(type.limits.temp.min),
      tempMax: type.limits.temp.max === null ? '' : String(type.limits.temp.max),
      productMin: type.limits.product.min === null ? '' : String(type.limits.product.min),
      productMax: type.limits.product.max === null ? '' : String(type.limits.product.max),
    })),
    sections: layout.sections.map(section => ({
      key: globalThis.crypto.randomUUID(),
      name: section.name,
      fromRow: String(section.fromRow),
      toRow: String(section.toRow),
      unitTypeId: section.unitTypeId,
    })),
  };
}

function blankDraft(): Draft {
  const type = newTypeForm();
  return {
    types: [type],
    sections: [newSectionForm(type.id, { fromRow: '1' })],
  };
}

export function AdminLayouts({
  privateKeyPem,
  managerIdentityId,
  onSaved,
}: {
  privateKeyPem: string;
  managerIdentityId?: string;
  /** Notified after a save so the dashboard can refresh shared layouts. */
  onSaved?: () => void;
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
      const latest = loaded.layouts[loaded.layouts.length - 1];
      if (latest) setDraft(draftFromLayout(latest));
      setStatus(loaded.layouts.length === 0
        ? 'No layouts saved yet. Define unit types and sections, then save the first version.'
        : `${loaded.layouts.length} layout version${loaded.layouts.length === 1 ? '' : 's'} loaded. The form is prefilled from the latest version.`
          + (loaded.failed > 0 ? ` ${loaded.failed} could not be decrypted.` : ''));
    } catch (error) {
      setStatus(error instanceof Error ? error.message : 'Could not load layouts.');
    } finally { setBusy(false); }
  }

  React.useEffect(() => { void loadLayouts(); }, [privateKeyPem, managerIdentityId]);

  async function saveLayout(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setBusy(true);
    setStatus('');
    try {
      const parseErrors: string[] = [];
      const parseField = (value: string, label: string): number | null => {
        try { return parseLimitInput(value, label); }
        catch (error) {
          parseErrors.push(error instanceof Error ? error.message : `Limit ${label} is invalid.`);
          return null;
        }
      };
      const unitTypes = draft.types.map(type => ({
        id: type.id,
        name: type.name,
        limits: {
          temp: { min: parseField(type.tempMin, `"${type.name}" temp minimum`), max: parseField(type.tempMax, `"${type.name}" temp maximum`) },
          product: { min: parseField(type.productMin, `"${type.name}" product minimum`), max: parseField(type.productMax, `"${type.name}" product maximum`) },
        },
      }));
      if (parseErrors.length) throw new Error(parseErrors.join(' '));
      const candidate: LayoutVersion = {
        version: 2,
        layoutVersion: nextLayoutVersionNumber(layouts),
        effectiveFrom: guardedSaveInstant(layouts),
        unitTypes,
        sections: draft.sections.map(section => ({
          name: section.name,
          fromRow: Number(section.fromRow),
          toRow: Number(section.toRow),
          unitTypeId: section.unitTypeId,
        })),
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
      onSaved?.();
      setStatus(
        `Saved layout version ${candidate.layoutVersion} (stored version ${ack.layoutVersion}), ` +
        `effective from ${new Date(candidate.effectiveFrom).toLocaleString()}. ` +
        'It was encrypted for every manager and is never sent to recorders.',
      );
    } catch (error) {
      setStatus(error instanceof Error ? error.message : 'Could not save the layout.');
    } finally { setBusy(false); }
  }

  function updateType(key: string, patch: Partial<TypeForm>) {
    setDraft(previous => ({
      ...previous,
      types: previous.types.map(type => type.key === key ? { ...type, ...patch } : type),
    }));
  }

  function removeType(key: string) {
    setDraft(previous => ({
      ...previous,
      types: previous.types.filter(type => type.key !== key),
    }));
  }

  function updateSection(key: string, patch: Partial<SectionForm>) {
    setDraft(previous => ({
      ...previous,
      sections: previous.sections.map(section => section.key === key ? { ...section, ...patch } : section),
    }));
  }

  function removeSection(key: string) {
    setDraft(previous => ({
      ...previous,
      sections: previous.sections.filter(section => section.key !== key),
    }));
  }

  return (
    <section className="admin-layouts" aria-labelledby="admin-layouts-title">
      <h2 id="admin-layouts-title">Layouts</h2>
      <p>
        Define unit types with their temp and product limits at the top (leave a bound blank for
        no limit on that side), then add sections below: each section names a recorder row range
        and one of those types. One Save button saves it all as a new encrypted version, effective
        at save time. Later versions never rewrite earlier readings: each session keeps the
        sections and limits of the version in effect at its hour. Layouts are encrypted for
        managers only and never sent to recorders.
      </p>
      <p role="status">{status}</p>
      {layouts.length > 0 && (
        <ul>
          {layouts.map(layout => (
            <li key={layout.layoutVersion}>
              Version {layout.layoutVersion} · from {new Date(layout.effectiveFrom).toLocaleString()} ·{' '}
              {layout.unitTypes.length} unit type{layout.unitTypes.length === 1 ? '' : 's'} ·{' '}
              {layout.sections.length} section{layout.sections.length === 1 ? '' : 's'}
            </li>
          ))}
        </ul>
      )}
      <div>
        <button type="button" disabled={busy} onClick={() => void loadLayouts()}>
          {busy ? 'Working…' : 'Reload layouts'}
        </button>
      </div>
      <form onSubmit={(event) => void saveLayout(event)}>
        <h3>Unit types</h3>
        {draft.types.map(type => (
          <fieldset key={type.key} className="unit-type-fields">
            <legend>Unit type</legend>
            <div className="unit-type-head">
              <label>
                Type name{' '}
                <input aria-label="Unit type name" value={type.name} onChange={event => updateType(type.key, { name: event.target.value })} />
              </label>
              <button type="button" disabled={busy} onClick={() => removeType(type.key)}>Remove type</button>
            </div>
            <div className="unit-type-limits">
              <label>Temp minimum °C <input aria-label={`${type.name} temp minimum`} inputMode="decimal" placeholder="No limit" value={type.tempMin} onChange={event => updateType(type.key, { tempMin: event.target.value })} /></label>
              <label>Temp maximum °C <input aria-label={`${type.name} temp maximum`} inputMode="decimal" placeholder="No limit" value={type.tempMax} onChange={event => updateType(type.key, { tempMax: event.target.value })} /></label>
              <label>Product minimum °C <input aria-label={`${type.name} product minimum`} inputMode="decimal" placeholder="No limit" value={type.productMin} onChange={event => updateType(type.key, { productMin: event.target.value })} /></label>
              <label>Product maximum °C <input aria-label={`${type.name} product maximum`} inputMode="decimal" placeholder="No limit" value={type.productMax} onChange={event => updateType(type.key, { productMax: event.target.value })} /></label>
            </div>
          </fieldset>
        ))}
        <button
          type="button"
          disabled={busy}
          onClick={() => setDraft(previous => ({ ...previous, types: [...previous.types, newTypeForm()] }))}
        >
          Add unit type
        </button>
        <h3>Sections</h3>
        {draft.sections.map(section => (
          <div key={section.key}>
            <label>
              Section name
              <input
                aria-label="Section name"
                value={section.name}
                onChange={event => updateSection(section.key, { name: event.target.value })}
              />
            </label>{' '}
            <label>
              From row
              <input
                aria-label="Section from row"
                type="number"
                min={1}
                max={50}
                step={1}
                value={section.fromRow}
                onChange={event => updateSection(section.key, { fromRow: event.target.value })}
              />
            </label>{' '}
            <label>
              To row
              <input
                aria-label="Section to row"
                type="number"
                min={1}
                max={50}
                step={1}
                value={section.toRow}
                onChange={event => updateSection(section.key, { toRow: event.target.value })}
              />
            </label>{' '}
            <label>
              Unit type
              <select
                aria-label="Section unit type"
                value={section.unitTypeId}
                onChange={event => updateSection(section.key, { unitTypeId: event.target.value })}
              >
                {draft.types.map(type => (
                  <option key={type.key} value={type.id}>
                    {type.name || 'Unnamed type'}
                  </option>
                ))}
              </select>
            </label>{' '}
            <button type="button" disabled={busy} onClick={() => removeSection(section.key)}>
              Remove section
            </button>
          </div>
        ))}
        <button
          type="button"
          disabled={busy}
          onClick={() => setDraft(previous => ({
            ...previous,
            sections: [...previous.sections, newSectionForm(previous.types[0]?.id ?? '')],
          }))}
        >
          Add section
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
