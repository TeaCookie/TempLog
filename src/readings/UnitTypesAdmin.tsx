import React from 'react';
import { getApiToken } from '../auth';
import {
  decryptUnitTypesConfig,
  emptyUnitTypesConfig,
  encryptUnitTypesConfig,
  parseLimitInput,
  validateUnitTypesConfig,
  type EncryptedUnitTypesConfig,
  type UnitTypesConfig,
} from './unit-types';

// Admin editor for private unit types and limits (issue #29).
//
// Everything typed here (type names, limits, door assignments) stays in
// this browser until it is encrypted with the padded envelope for every
// current manager, then sent as one opaque blob. The server stores that
// blob behind manager-only auth and never receives the values;
// recorders cannot read or write this configuration at all. Saving uses
// the loaded revision as an optimistic-concurrency check, so saving from
// a stale copy fails with a clear message instead of overwriting.

type TypeForm = { id: string; name: string; tempMin: string; tempMax: string; productMin: string; productMax: string };
type DoorForm = { doorId: string; typeId: string };

function configToForm(config: UnitTypesConfig): { types: TypeForm[]; doors: DoorForm[] } {
  return {
    types: config.types.map(type => ({
      id: type.id,
      name: type.name,
      tempMin: type.limits.temp.min === null ? '' : String(type.limits.temp.min),
      tempMax: type.limits.temp.max === null ? '' : String(type.limits.temp.max),
      productMin: type.limits.product.min === null ? '' : String(type.limits.product.min),
      productMax: type.limits.product.max === null ? '' : String(type.limits.product.max),
    })),
    doors: Object.entries(config.doorTypes).map(([doorId, typeId]) => ({ doorId, typeId })),
  };
}

function formToConfig(form: { types: TypeForm[]; doors: DoorForm[] }): UnitTypesConfig {
  const seenDoors = new Set<string>();
  const doorTypes: Record<string, string> = {};
  for (const door of form.doors) {
    const doorId = door.doorId.trim();
    if (!doorId) continue;
    if (seenDoors.has(doorId)) throw new Error(`Door "${doorId}" is assigned a unit type twice.`);
    seenDoors.add(doorId);
    doorTypes[doorId] = door.typeId;
  }
  return validateUnitTypesConfig({
    version: 1,
    types: form.types.map(type => ({
      id: type.id,
      name: type.name,
      limits: {
        temp: { min: parseLimitInput(type.tempMin, `"${type.name}" temp minimum`), max: parseLimitInput(type.tempMax, `"${type.name}" temp maximum`) },
        product: { min: parseLimitInput(type.productMin, `"${type.name}" product minimum`), max: parseLimitInput(type.productMax, `"${type.name}" product maximum`) },
      },
    })),
    doorTypes,
  });
}

export function UnitTypesAdmin({
  privateKeyPem,
  managerIdentityId,
  onConfigChange,
}: {
  privateKeyPem: string;
  managerIdentityId?: string;
  onConfigChange?: (config: UnitTypesConfig | null) => void;
}) {
  const [form, setForm] = React.useState(() => configToForm(emptyUnitTypesConfig()));
  const [revision, setRevision] = React.useState(0);
  const [loaded, setLoaded] = React.useState(false);
  const [busy, setBusy] = React.useState(false);
  const [status, setStatus] = React.useState('');

  async function loadConfig() {
    setBusy(true); setStatus('');
    try {
      const token = await getApiToken();
      if (!token) throw new Error('Your sign-in has expired.');
      const response = await fetch('/api/unit-types-config', { headers: { Authorization: 'Bearer ' + token }, cache: 'no-store' });
      const result = await response.json() as { envelope?: EncryptedUnitTypesConfig | null; revision?: number; error?: string };
      if (!response.ok) throw new Error(result.error ?? 'Could not load the unit types configuration.');
      setRevision(typeof result.revision === 'number' ? result.revision : 0);
      if (!result.envelope) {
        setForm(configToForm(emptyUnitTypesConfig()));
        setLoaded(true);
        onConfigChange?.(emptyUnitTypesConfig());
        setStatus('No unit types saved yet. Define types and limits below, then save.');
        return;
      }
      const config = await decryptUnitTypesConfig(result.envelope, privateKeyPem, managerIdentityId ? { managerIdentityId } : undefined);
      setForm(configToForm(config));
      setLoaded(true);
      onConfigChange?.(config);
      setStatus('Unit types and limits decrypted and loaded.');
    } catch (error) {
      setStatus(error instanceof Error ? error.message : 'Could not load the unit types configuration.');
    } finally { setBusy(false); }
  }

  async function saveConfig() {
    setBusy(true); setStatus('');
    try {
      const config = formToConfig(form);
      const token = await getApiToken();
      if (!token) throw new Error('Your sign-in has expired.');
      const keysResponse = await fetch('/api/readings/public-key', { headers: { Authorization: 'Bearer ' + token }, cache: 'no-store' });
      const keys = await keysResponse.json() as { managers?: Array<{ managerIdentityId: string; publicKeyPem: string; keyId?: string }>; error?: string };
      if (!keysResponse.ok || !keys.managers?.length) throw new Error(keys.error ?? 'No current manager keys are available to encrypt for.');
      const envelope = await encryptUnitTypesConfig(config, keys.managers);
      const response = await fetch('/api/unit-types-config', {
        method: 'PUT',
        headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' },
        body: JSON.stringify({ envelope, expectedRevision: revision }),
        cache: 'no-store',
      });
      const result = await response.json() as { revision?: number; currentRevision?: number; error?: string };
      if (response.status === 409) {
        throw new Error('The unit types configuration changed on another device since it was loaded. Load the latest version before saving.');
      }
      if (!response.ok || typeof result.revision !== 'number') throw new Error(result.error ?? 'Could not save the unit types configuration.');
      setRevision(result.revision);
      setLoaded(true);
      onConfigChange?.(config);
      setStatus('Unit types and limits saved encrypted. The server holds only the sealed blob.');
    } catch (error) {
      setStatus(error instanceof Error ? error.message : 'Could not save the unit types configuration.');
    } finally { setBusy(false); }
  }

  function updateType(id: string, patch: Partial<TypeForm>) {
    setForm(previous => ({ ...previous, types: previous.types.map(type => type.id === id ? { ...type, ...patch } : type) }));
  }

  function addType() {
    const id = `type-${Math.random().toString(36).slice(2, 10)}`;
    setForm(previous => ({
      ...previous,
      types: [...previous.types, { id, name: 'New unit type', tempMin: '', tempMax: '', productMin: '', productMax: '' }],
    }));
  }

  function removeType(id: string) {
    setForm(previous => ({
      types: previous.types.filter(type => type.id !== id),
      doors: previous.doors.filter(door => door.typeId !== id),
    }));
  }

  function updateDoor(index: number, patch: Partial<DoorForm>) {
    setForm(previous => ({ ...previous, doors: previous.doors.map((door, i) => i === index ? { ...door, ...patch } : door) }));
  }

  return (
    <section className="unit-types" aria-labelledby="unit-types-title">
      <h2 id="unit-types-title">Unit types and limits</h2>
      <p>
        Define each unit type with its acceptable temp and product ranges (leave a bound blank for no
        limit on that side), then assign a type to each door by its permanent door ID. Assignments follow
        the door when rows are renumbered. Everything here is encrypted in this browser before it is
        sent: the server stores only a sealed blob, and recorders never receive types, limits, or
        assignments. Readings outside their door's limits are highlighted in the admin views.
      </p>
      <p>
        <button type="button" disabled={busy} onClick={() => void loadConfig()}>{busy ? 'Working…' : loaded ? 'Reload saved unit types' : 'Load saved unit types'}</button>{' '}
        <button type="button" disabled={busy} onClick={() => void saveConfig()}>Save encrypted unit types</button>
      </p>
      <p role="status">{status}</p>
      {form.types.map(type => (
        <fieldset key={type.id} className="unit-type-fields">
          <legend>
            <label>
              Type name{' '}
              <input aria-label="Unit type name" value={type.name} onChange={event => updateType(type.id, { name: event.target.value })} />
            </label>{' '}
            <button type="button" disabled={busy} onClick={() => removeType(type.id)}>Remove type</button>
          </legend>
          <label>Temp minimum °C <input aria-label={`${type.name} temp minimum`} inputMode="decimal" placeholder="No limit" value={type.tempMin} onChange={event => updateType(type.id, { tempMin: event.target.value })} /></label>
          <label>Temp maximum °C <input aria-label={`${type.name} temp maximum`} inputMode="decimal" placeholder="No limit" value={type.tempMax} onChange={event => updateType(type.id, { tempMax: event.target.value })} /></label>
          <label>Product minimum °C <input aria-label={`${type.name} product minimum`} inputMode="decimal" placeholder="No limit" value={type.productMin} onChange={event => updateType(type.id, { productMin: event.target.value })} /></label>
          <label>Product maximum °C <input aria-label={`${type.name} product maximum`} inputMode="decimal" placeholder="No limit" value={type.productMax} onChange={event => updateType(type.id, { productMax: event.target.value })} /></label>
        </fieldset>
      ))}
      <p><button type="button" disabled={busy} onClick={addType}>Add unit type</button></p>
      <h3>Door assignments</h3>
      {form.doors.length === 0 && <p>No doors assigned yet. Add a door ID from the layouts and choose its unit type.</p>}
      {form.doors.map((door, index) => (
        <p key={index}>
          <label>
            Door ID{' '}
            <input aria-label="Door ID" value={door.doorId} onChange={event => updateDoor(index, { doorId: event.target.value })} />
          </label>{' '}
          <label>
            Unit type{' '}
            <select aria-label="Door unit type" value={door.typeId} onChange={event => updateDoor(index, { typeId: event.target.value })}>
              {form.types.map(type => <option key={type.id} value={type.id}>{type.name}</option>)}
            </select>
          </label>{' '}
          <button type="button" disabled={busy} onClick={() => setForm(previous => ({ ...previous, doors: previous.doors.filter((_, i) => i !== index) }))}>Remove door</button>
        </p>
      ))}
      <p>
        <button
          type="button"
          disabled={busy || form.types.length === 0}
          onClick={() => setForm(previous => ({ ...previous, doors: [...previous.doors, { doorId: '', typeId: previous.types[0]?.id ?? '' }] }))}
        >
          Add door assignment
        </button>
      </p>
    </section>
  );
}
