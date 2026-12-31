import { expect, test } from '@playwright/test';
import pg from 'pg';

const { Pool } = pg;
const database = new Pool({ connectionString: process.env.DATABASE_URL ?? 'postgres://templog:templog@localhost:5432/templog' });

test('recorder uploads one fixed-size encrypted session and admin decrypts it', async ({ page, browser }) => {
  // Heavyweight crypto flow (two admin-key generations, repeated 87 KB
  // envelope operations, recovery rotation): 60 s proved marginal on
  // loaded 2-worker CI runners, so allow 120 s like the web server.
  test.setTimeout(120_000);
  let sessionId: string | undefined;
  let recoveryKey = '';
  let freshContext: Awaited<ReturnType<typeof browser.newContext>> | undefined;
  try {
    await page.goto('/');
    await page.getByLabel('Email').fill('manager@example.test');
    await page.getByLabel('Password').fill('manager-test-password');
    await page.getByRole('button', { name: 'Sign in' }).click();
    await page.getByLabel('Create a separate admin key passphrase').fill('separate-admin-passphrase-123');
    await page.getByLabel('Confirm passphrase').fill('separate-admin-passphrase-123');
    const saveAdminKey = page.waitForRequest(request =>
      request.url().endsWith('/api/readings/manager-identity') && request.method() === 'PUT');
    await page.getByRole('button', { name: 'Create admin key' }).click();
    const keyRequest = await saveAdminKey;
    const keyBody = keyRequest.postDataJSON() as Record<string, unknown>;
    expect(keyBody.publicKeyPem).toContain('BEGIN PUBLIC KEY');
    expect(keyBody.passphrase).toBeUndefined();
    expect(JSON.stringify(keyBody)).not.toContain('BEGIN PRIVATE KEY');
    await expect(page.getByRole('heading', { name: 'Your printed recovery key' })).toBeVisible();
    recoveryKey = (await page.getByLabel('Recovery key', { exact: true }).textContent())?.trim() ?? '';
    expect(recoveryKey).toMatch(/^[A-Za-z0-9_-]{43}$/);
    const vault = await database.query<{ public_key_pem: string; encrypted_private_key: string }>(
      "SELECT public_key_pem, encrypted_private_key FROM manager_identities WHERE status = 'current'",
    );
    expect(vault.rowCount).toBe(1);
    expect(vault.rows[0].public_key_pem).toContain('BEGIN PUBLIC KEY');
    expect(vault.rows[0].encrypted_private_key).not.toContain('BEGIN PRIVATE KEY');
    // #203: this manager is not the designated owner, so their new identity
    // starts unadmitted and recorders would not be offered it. Admit it
    // directly (the signed-directory-publish equivalent for this fixture)
    // so the recorder offered set below contains the manager, as before.
    const admitted = await database.query(
      "UPDATE manager_identities SET admitted = TRUE WHERE status = 'current' RETURNING id",
    );
    expect(admitted.rowCount).toBe(1);
    await page.getByRole('button', { name: "I've stored my recovery key" }).click();
    await expect(page.getByRole('button', { name: 'Lock admin key' })).toBeVisible();
    // The fingerprint a recorder must enter comes from the manager's own
    // Key & security page (shared out-of-band), never from the recorder
    // device itself. Capture it here like a manager handing it over.
    await page.getByRole('link', { name: 'Key & security' }).click();
    const managerFingerprint = (await page.getByLabel('Admin public key fingerprint').textContent())?.trim() ?? '';
    expect(managerFingerprint).toMatch(/^[A-F0-9 ]+$/);
    await page.getByRole('button', { name: 'Sign out' }).click();

    await page.getByLabel('Email').fill('recorder@example.test');
    await page.getByLabel('Password').fill('recorder-test-password');
    const publicKeyResponse = page.waitForResponse(response =>
      response.url().endsWith('/api/readings/public-key') && response.request().method() === 'GET');
    await page.getByRole('button', { name: 'Sign in' }).click();
    const publicKeyPayload = await (await publicKeyResponse).json() as {
      managers: Array<{ managerIdentityId: string; publicKeyPem: string; keyId: string }>;
    };
    expect(Object.keys(publicKeyPayload)).toEqual(['managers']);
    expect(publicKeyPayload.managers).toHaveLength(1);
    expect(publicKeyPayload.managers[0].publicKeyPem).toContain('BEGIN PUBLIC KEY');
    expect(publicKeyPayload.managers[0].keyId).toMatch(/^[A-F0-9]{64}$/);
    expect(JSON.stringify(publicKeyPayload)).not.toContain('PRIVATE KEY');
    // The prompt deliberately shows no fingerprint to copy: the recorder
    // enters the values captured from the manager's dashboard above.
    await expect(page.getByLabel(/Downloaded manager public key fingerprint/)).toHaveCount(0);
    await page.getByLabel('Manager fingerprints from your manager (all managers)').fill('0'.repeat(64));
    await page.getByRole('button', { name: 'Verify fingerprint set' }).click();
    await expect(page.getByText('The entered fingerprints do not match the full manager set offered by the server. Check the values your manager gave you and try again. Do not copy fingerprints from this device: that would prove nothing.')).toBeVisible();
    await page.getByLabel('Manager fingerprints from your manager (all managers)').fill(managerFingerprint);
    await page.getByRole('button', { name: 'Verify fingerprint set' }).click();
    await expect(page.getByText('The full manager fingerprint set verified and saved on this device.')).toBeVisible();

    await expect(page.getByRole('heading', { name: 'Record a session' })).toBeVisible();
    const creation = page.waitForResponse(response =>
      response.url().endsWith('/api/readings/sessions/create') && response.request().method() === 'POST', { timeout: 15_000 });
    await page.getByRole('button', { name: 'Use previous hour' }).click();
    const creationResponse = await creation;
    expect(creationResponse.ok()).toBe(true);
    const creationBody = await creationResponse.json() as { resumed: boolean; session: { hourSlot: string; deadline: string } };
    expect(creationBody.resumed).toBe(false);
    expect(new Date(creationBody.session.hourSlot).getUTCMinutes()).toBe(0);
    expect(new Date(creationBody.session.deadline).getTime() - new Date(creationBody.session.hourSlot).getTime()).toBe(2 * 60 * 60 * 1000);
    await expect(page.getByText(/Hour:/)).toBeVisible();
    await expect(page.getByRole('button', { name: 'Save & next' })).toBeEnabled();
    await page.getByRole('button', { name: 'Skip product: Off' }).click();
    await page.getByRole('button', { name: '1', exact: true }).click();
    await page.getByRole('button', { name: '6', exact: true }).click();
    await page.getByRole('button', { name: '.', exact: true }).click();
    await page.getByRole('button', { name: '4', exact: true }).click();
    const upload = page.waitForResponse(response =>
      response.url().includes('/api/readings/sessions/') && response.request().method() === 'PUT', { timeout: 15_000 });
    await page.getByRole('button', { name: 'Save & next' }).click();
    const response = await upload;
    expect(response.ok()).toBe(true);

    await expect(page.getByRole('button', { name: 'Row 1 product: empty' })).toBeVisible();
    await page.getByRole('button', { name: 'Skip product: On' }).click();
    await page.getByRole('button', { name: 'Row 1 temperature: -16.4 degrees' }).click();
    await page.getByRole('button', { name: 'Clear', exact: true }).click();
    await expect(page.getByRole('button', { name: 'Row 1 temperature: not recorded' })).toBeVisible();
    await page.getByRole('button', { name: '1', exact: true }).click();
    await page.getByRole('button', { name: '5', exact: true }).click();
    await page.getByRole('button', { name: '.', exact: true }).click();
    await page.getByRole('button', { name: '4', exact: true }).click();
    const correction = page.waitForResponse(response =>
      response.url().includes('/api/readings/sessions/') && response.request().method() === 'PUT', { timeout: 15_000 });
    await page.getByRole('button', { name: 'Save & next' }).click();
    expect((await correction).ok()).toBe(true);
    await expect(page.getByRole('button', { name: 'Row 1 temperature: -15.4 degrees' })).toBeVisible();

    const localDump = await page.evaluate(async () => {
      const parts: string[] = [];
      for (let index = 0; index < localStorage.length; index += 1) {
        const key = localStorage.key(index);
        if (key) parts.push(String(localStorage.getItem(key)));
      }
      const db = await new Promise<IDBDatabase>((resolve, reject) => {
        const request = indexedDB.open('templog-local');
        request.onsuccess = () => resolve(request.result);
        request.onerror = () => reject(request.error);
      });
      for (const name of [...db.objectStoreNames]) {
        const records = await new Promise<unknown[]>((resolve, reject) => {
          const request = db.transaction(name, 'readonly').objectStore(name).getAll();
          request.onsuccess = () => resolve(request.result);
          request.onerror = () => reject(request.error);
        });
        parts.push(...records.map(record => JSON.stringify(record)));
      }
      db.close();
      return parts.join('\n');
    });
    expect(localDump).toContain('ciphertext');
    expect(localDump).not.toContain('-15.4');
    expect(localDump).not.toContain('15.4');

    await page.route('**/api/readings/sessions/**', route => route.abort());
    await page.getByRole('button', { name: 'Row 1 temperature: -15.4 degrees' }).click();
    for (let i = 0; i < 4; i++) await page.getByRole('button', { name: 'Backspace' }).click();
    await page.getByRole('button', { name: '1', exact: true }).click();
    await page.getByRole('button', { name: '4', exact: true }).click();
    await page.getByRole('button', { name: '.', exact: true }).click();
    await page.getByRole('button', { name: '4', exact: true }).click();
    // Painted cells do not prove the encrypted local save landed: local
    // commits paint first and persist behind the coalescing saver. The
    // debounced sync PUT only fires after its pending-envelope save has
    // been awaited, so awaiting the (aborted) PUT attempt makes the
    // reload below deterministic instead of racing the saver.
    const resyncAttempt = page.waitForRequest(request =>
      request.url().includes('/api/readings/sessions/') && request.method() === 'PUT', { timeout: 15_000 });
    await page.getByRole('button', { name: 'Save & next' }).click();
    await expect(page.getByRole('button', { name: 'Row 1 temperature: -14.4 degrees' })).toBeVisible();
    await resyncAttempt;

    await page.reload();
    await expect(page.getByRole('heading', { name: 'Resume session' })).toBeVisible({ timeout: 15_000 });
    await expect(page.getByRole('button', { name: 'Row 1 temperature: -14.4 degrees' })).toBeVisible();
    const resync = page.waitForResponse(response =>
      response.url().includes('/api/readings/sessions/') && response.request().method() === 'PUT', { timeout: 15_000 });
    await page.unroute('**/api/readings/sessions/**');
    await page.evaluate(() => window.dispatchEvent(new Event('online')));
    expect((await resync).ok()).toBe(true);

    // Voice entry (#19): typed word sequences in place of the mic, via the
    // dev-only window.__templogVoiceTest seam. The manual correction steps
    // above toggled skip-product back off, so turn it on for the voice
    // assertions below (negative toggle is on by default throughout).
    const skipToggle = page.getByRole('button', { name: /^Skip product:/ });
    if ((await skipToggle.textContent())?.includes('Off')) await skipToggle.click();
    await page.getByRole('button', { name: 'Row 2 temperature: not recorded' }).click();
    await page.evaluate(async () => {
      const seam = (window as unknown as {
        __templogVoiceTest: { start: () => Promise<void>; injectWords: (words: string) => boolean };
      }).__templogVoiceTest;
      await seam.start();
    });
    await expect(page.getByRole('button', { name: 'Stop voice entry' })).toBeVisible();
    await page.evaluate(() => {
      const seam = (window as unknown as {
        __templogVoiceTest: { injectWords: (words: string) => boolean };
      }).__templogVoiceTest;
      seam.injectWords('sixteen four');
    });
    await expect(page.getByRole('button', { name: 'Row 2 temperature: -16.4 degrees' })).toBeVisible();
    await expect(page.getByRole('button', { name: 'Row 2 product: empty' })).toBeVisible();
    await expect(page.locator('.focused-cell')).toHaveText('Row 3 · Temp');
    const flashed = await page.evaluate(async () => {
      const seam = (window as unknown as {
        __templogVoiceTest: { injectWords: (words: string) => boolean };
      }).__templogVoiceTest;
      seam.injectWords('banana split');
      await new Promise(resolve => setTimeout(resolve, 50));
      return document.querySelector('.recorder-cell.is-voice-rejected') !== null;
    });
    expect(flashed).toBe(true);
    await expect(page.getByRole('button', { name: 'Stop voice entry' }))
      .toHaveAttribute('data-voice-reject-count', '1');
    await expect(page.getByText("Didn't recognize that number. Try again.")).toBeVisible();
    await expect(page.getByRole('button', { name: 'Row 3 temperature: not recorded' })).toBeVisible();
    await expect(page.locator('.focused-cell')).toHaveText('Row 3 · Temp');
    await page.evaluate(() => {
      const seam = (window as unknown as {
        __templogVoiceTest: { injectWords: (words: string) => boolean; stop: () => Promise<void> };
      }).__templogVoiceTest;
      seam.injectWords('positive four');
    });
    await expect(page.getByRole('button', { name: 'Row 3 temperature: 4 degrees' })).toBeVisible();
    await expect(page.getByRole('button', { name: 'Row 3 product: empty' })).toBeVisible();
    await expect(page.locator('.focused-cell')).toHaveText('Row 4 · Temp');
    await page.evaluate(async () => {
      const seam = (window as unknown as {
        __templogVoiceTest: { stop: () => Promise<void> };
      }).__templogVoiceTest;
      await seam.stop();
    });
    await expect(page.getByRole('button', { name: 'Start voice entry' }))
      .toHaveAttribute('data-voice-listening', 'false');

    await page.route('**/api/readings/sessions/**', route => route.abort());
    // The heading paints from memory before the queued Finish is written
    // to encrypted local storage, so reloading on the heading alone can
    // interrupt the save and lose finishRequested (the CI flake: heading
    // never reappears after reload). finishSession awaits the local save
    // before syncing, so the finalize attempt firing (and being aborted)
    // proves the queued Finish is durable; wait for it before reloading.
    const finishAttempted = page.waitForRequest(request =>
      request.url().includes('/api/readings/sessions/') && request.method() === 'POST' && request.url().includes('/finalize'), { timeout: 15_000 });
    await page.getByRole('button', { name: 'Finish' }).click();
    await expect(page.getByRole('heading', { name: 'Finish queued' })).toBeVisible();
    await finishAttempted;
    await page.reload();
    await expect(page.getByRole('heading', { name: 'Finish queued' })).toBeVisible({ timeout: 15_000 });
    await expect(page.getByRole('button', { name: 'Retry upload' })).toBeVisible();
    const finishRequest = page.waitForResponse(response =>
      response.url().includes('/api/readings/sessions/') && response.request().method() === 'POST' && response.url().includes('/finalize'), { timeout: 30_000 });
    const syncCompleteRequest = page.waitForResponse(response =>
      response.url().includes('/api/readings/sessions/') && response.request().method() === 'POST' && response.url().includes('/sync-complete'), { timeout: 30_000 });
    await page.unroute('**/api/readings/sessions/**');
    // The background sync (heartbeat/reconnect) may win the race after
    // unrouting and finish the upload first, unmounting the Retry
    // button mid-click ("element was detached from the DOM" retry
    // loop). That is success, not a failure: proceed on the responses.
    await Promise.race([
      page.getByRole('button', { name: 'Retry upload' }).click({ timeout: 15_000 }).catch(() => {}),
      finishRequest.then(() => {}),
    ]);
    const finishResponse = await finishRequest;
    expect(finishResponse.ok()).toBe(true);
    // Frozen #76 contract: finalize acknowledges finalization only; the
    // client must then confirm sync completion before deleting local data.
    const finishBody = await finishResponse.json() as { ack: string; recordingStatus: string; syncCompleteAck: boolean; finalizationAck: boolean };
    expect(finishBody).toMatchObject({ ack: 'finalize', recordingStatus: 'finalized', finalizationAck: true, syncCompleteAck: false });
    const syncCompleteResponse = await syncCompleteRequest;
    expect(syncCompleteResponse.ok()).toBe(true);
    const syncCompleteBody = await syncCompleteResponse.json() as { ack: string; syncCompleteAck: boolean };
    expect(syncCompleteBody).toMatchObject({ ack: 'sync-complete', syncCompleteAck: true });
    await expect(page.getByRole('heading', { name: 'Record a session' })).toBeVisible();
    await expect(page.getByText('Session finished and uploaded.')).toBeVisible();
    await expect(page.getByRole('button', { name: 'Row 1 temperature: -15.4 degrees' })).toHaveCount(0);
    await expect(page.getByRole('button', { name: 'Save & next' })).toHaveCount(0);

    await page.reload();
    await expect(page.getByRole('heading', { name: 'Record a session' })).toBeVisible();
    await expect(page.getByRole('button', { name: 'Row 1 temperature: -15.4 degrees' })).toHaveCount(0);
    await page.getByRole('button', { name: 'Use previous hour' }).click();
    await expect(page.getByText('This hour slot has already been finalized.')).toBeVisible();

    const stored = await database.query<{
      id: string; account_uid: string; device_id: string; hour_slot: Date; recording_status: string; sync_status: string;
      snapshot_version: number; finalization_reason: string; envelope_version: number;
      wrapped_key: string | null; key_wraps: { managerIdentityId: string; keyId: string; wrappedKey: string }[] | string | null;
      iv: string; ciphertext: string; uploaded_at: Date; updated_at: Date;
    }>("SELECT * FROM sessions WHERE account_uid = 'recorder@example.test' ORDER BY uploaded_at DESC LIMIT 1");
    expect(stored.rowCount).toBe(1);
    const session = stored.rows[0];
    sessionId = session.id;
    expect(session.account_uid).toBe('recorder@example.test');
    expect(session.recording_status).toBe('finalized');
    expect(session.sync_status).toBe('complete');
    expect(session.finalization_reason).toBe('finish');
    expect(session.snapshot_version).toBeGreaterThanOrEqual(2);
    expect(session.hour_slot.getUTCMinutes()).toBe(0);
    // Envelope v2 (#69): no single wrapped_key; the fresh session key is
    // wrapped per manager in key_wraps JSONB.
    expect(session.envelope_version).toBe(2);
    expect(session.wrapped_key).toBeNull();
    const wraps = typeof session.key_wraps === 'string' ? JSON.parse(session.key_wraps) : session.key_wraps;
    expect(Array.isArray(wraps)).toBe(true);
    expect(wraps.length).toBeGreaterThanOrEqual(1);
    for (const wrap of wraps) {
      expect(wrap.wrappedKey).toMatch(/^[A-Za-z0-9_-]{342}$/);
      expect(wrap.keyId).toMatch(/^[0-9A-Fa-f]{64}$/);
      expect(typeof wrap.managerIdentityId).toBe('string');
    }
    expect(session.iv).toMatch(/^[A-Za-z0-9_-]{16}$/);
    expect(session.ciphertext).toMatch(/^[A-Za-z0-9_-]{87403}$/);
    expect(Object.keys(session).sort()).toEqual([
      'account_uid','ciphertext','device_id','envelope_version','finalization_reason','finalized_at','hour_slot','id','iv',
      'key_wraps','recording_status','snapshot_version','sync_completed_at','sync_status','updated_at','uploaded_at','wrapped_key',
    ]);
    expect(session.ciphertext).not.toContain('-14.4');
    await page.getByRole('button', { name: 'Sign out' }).click();

    freshContext = await browser.newContext();
    const freshPage = await freshContext.newPage();
    await freshPage.goto('/');
    await freshPage.getByLabel('Email').fill('manager@example.test');
    await freshPage.getByLabel('Password').fill('manager-test-password');
    await freshPage.getByRole('button', { name: 'Sign in' }).click();
    await freshPage.getByRole('button', { name: 'Recover on this device' }).click();
    await freshPage.getByLabel('Printed recovery key').fill(recoveryKey);
    await freshPage.getByLabel('Create a new admin key passphrase').fill('new-admin-passphrase-456');
    await freshPage.getByLabel('Confirm new passphrase').fill('new-admin-passphrase-456');
    await freshPage.getByRole('button', { name: 'Recover admin key' }).click();
    // Recovery rotates the recovery key on use (#74): the used key is
    // invalidated and a replacement is shown for printing/storage.
    await expect(freshPage.getByText('Admin key recovered. Your previous recovery key was invalidated; store the replacement recovery key now.')).toBeVisible();
    await expect(freshPage.getByLabel('Recovery key', { exact: true })).toBeVisible();
    await freshPage.getByRole('button', { name: "I've stored my recovery key" }).click();
    await freshPage.getByRole('button', { name: 'Load sessions' }).click();
    await expect(freshPage.getByRole('heading', { name: 'Admin sessions' })).toBeVisible();
    // The omni-scrollable grid opens the selected cell's full history in
    // its detail popup; there is no expanded "Show rows" list anymore.
    const tempCell = freshPage.getByRole('button', { name: /Row 1, .*temp, -14\.4°/i });
    await expect(tempCell).toBeVisible();
    await tempCell.click();
    const details = freshPage.getByRole('dialog', { name: 'Reading details' });
    for (let hour = 9; hour <= 17; hour += 1) {
      await expect(freshPage.locator(`.manager-grid-table thead th[data-hour="${hour}"]`).first()).toBeVisible();
    }
    await expect(freshPage.locator('.manager-grid-corner')).toHaveCSS('width', '36px');
    await expect(details.getByRole('button', { name: 'Load history' })).toHaveCount(0);
    await expect(details.getByText('Reading history')).toBeVisible();
    // Temp history: Clear wiped the -16.4 entry with the cell (#132 em-dash
    // semantics), so only -15.4 (after Clear) and -14.4 (draft overwrite) remain.
    await expect(details.locator('.manager-grid-history p')).toHaveCount(2);

    const productCell = freshPage.getByRole('button', { name: /Row 1, .*product, Empty/i });
    await expect(productCell).toBeVisible();
    await productCell.click();
    const productDetails = freshPage.getByRole('dialog', { name: 'Reading details' });
    await expect(productDetails.getByText('Reading history')).toBeVisible();
    await expect(productDetails.locator('.manager-grid-history p')).toHaveCount(1);
  } finally {
    if (freshContext) await freshContext.close().catch(() => {});
    // Best-effort cleanup: on test timeout, afterAll may already have
    // ended the pool, and a pool error here must not mask the real
    // failure. CI databases are ephemeral per run.
    try {
      if (sessionId) await database.query('DELETE FROM sessions WHERE id=$1', [sessionId]);
      await database.query("DELETE FROM sessions WHERE account_uid = 'recorder@example.test'");
      await database.query('DELETE FROM manager_identities');
    } catch { /* pool already ended on the timeout path */ }
  }
});

test('session API assigns slots, resumes drafts, and guards snapshot versions', async ({ request }) => {
  const account = 'recorder2@example.test';
  const deviceA = '123e4567-e89b-42d3-a456-426614174100';
  const deviceB = '123e4567-e89b-42d3-a456-426614174101';
  let managerSessionId: string | undefined;
  const envelope = (character: string) => ({
    version: 1, wrappedKey: 'W'.repeat(342), iv: 'I'.repeat(16), ciphertext: character.repeat(87_403),
  });
  try {
    const managerLogin = await request.post('/api/auth/login', {
      data: { email: 'manager@example.test', password: 'manager-test-password' },
    });
    expect(managerLogin.ok()).toBe(true);
    const managerToken = (await managerLogin.json()).token as string;
    const headers = (token: string) => ({ Authorization: `Bearer ${token}` });
    let login = await request.post('/api/auth/login', {
      data: { email: account, password: 'recorder2-test-password' },
    });
    if (!login.ok()) {
      await database.query('DELETE FROM app_users WHERE email = $1', [account]);
      const createdRecorder = await request.post('/api/recorders', {
        headers: headers(managerToken),
        data: { email: account, password: 'recorder2-test-password', phoneNumber: '+14155550199' },
      });
      expect([200, 201, 409]).toContain(createdRecorder.status());
      login = await request.post('/api/auth/login', {
        data: { email: account, password: 'recorder2-test-password' },
      });
    }
    expect(login.ok()).toBe(true);
    const token = (await login.json()).token as string;
    const create = (deviceId: string, previousHour = false) => request.post('/api/readings/sessions/create', {
      headers: headers(token), data: { deviceId, previousHour },
    });

    const before = Date.now();
    const created = await create(deviceA);
    expect(created.status()).toBe(201);
    const createdBody = await created.json();
    expect(createdBody.resumed).toBe(false);
    const hourSlot = new Date(createdBody.session.hourSlot);
    expect(hourSlot.getUTCMinutes()).toBe(0);
    expect(hourSlot.getTime()).toBeGreaterThanOrEqual(new Date(before).setUTCMinutes(0, 0, 0) - 1000);
    expect(new Date(createdBody.session.deadline).getTime() - hourSlot.getTime()).toBe(2 * 60 * 60 * 1000);
    expect(createdBody.session).toMatchObject({ recordingStatus: 'draft', syncStatus: 'pending', snapshotVersion: 0 });
    const sessionId = createdBody.session.id as string;

    const resumed = await create(deviceA);
    expect(resumed.status()).toBe(200);
    expect((await resumed.json()).session.id).toBe(sessionId);

    const otherDevice = await create(deviceB);
    // The other device shares this account, so it hits the same slot: finalized check happens
    // after finalize below; while draft it must report the slot as in progress elsewhere.
    expect(otherDevice.status()).toBe(409);
    expect((await otherDevice.json()).code).toBe('slot-in-progress');

    const invalid = await request.post('/api/readings/sessions/create', {
      headers: headers(token), data: { deviceId: deviceA, previousHour: 'yes' },
    });
    expect(invalid.status()).toBe(400);
    // #184: managers (owner included) can start their own live session.
    // Per-(account, hour slot) uniqueness keeps it separate from the
    // recorder's session for the same slot.
    const managerCreate = await request.post('/api/readings/sessions/create', {
      headers: headers(managerToken), data: { deviceId: deviceA },
    });
    expect(managerCreate.status()).toBe(201);
    const managerBody = await managerCreate.json();
    expect(managerBody.resumed).toBe(false);
    expect(managerBody.session.id).not.toBe(sessionId);
    expect(managerBody.session.hourSlot).toBe(createdBody.session.hourSlot);
    managerSessionId = managerBody.session.id as string;
    // Cross-account writes stay refused: a manager cannot drive the
    // recorder's session (the ownership binding returns 404, not 403).
    const managerDraft = await request.put(`/api/readings/sessions/${sessionId}/draft`, {
      headers: headers(managerToken),
      data: { deviceId: deviceA, snapshotVersion: 1, envelope: envelope('A') },
    });
    expect(managerDraft.status()).toBe(404);

    const putDraft = (version: number, character: string) => request.put(`/api/readings/sessions/${sessionId}/draft`, {
      headers: headers(token), data: { deviceId: deviceA, snapshotVersion: version, envelope: envelope(character) },
    });
    const first = await putDraft(1, 'A');
    expect(first.status()).toBe(200);
    expect(await first.json()).toMatchObject({ snapshotVersion: 1, recordingStatus: 'draft', syncCompleteAck: false });
    expect((await putDraft(1, 'A')).status()).toBe(200);
    const conflict = await putDraft(1, 'B');
    expect(conflict.status()).toBe(409);
    expect((await conflict.json()).code).toBe('snapshot-version-conflict');
    expect((await putDraft(2, 'B')).status()).toBe(200);
    const stale = await putDraft(1, 'A');
    expect(stale.status()).toBe(409);
    expect(await stale.json()).toMatchObject({ code: 'stale-snapshot', currentVersion: 2 });

    const otherState = await request.get(`/api/readings/sessions/${sessionId}/state?deviceId=${deviceB}`, { headers: headers(token) });
    expect(otherState.status()).toBe(403);

    const finalize = () => request.post(`/api/readings/sessions/${sessionId}/finalize`, {
      headers: headers(token), data: { deviceId: deviceA, snapshotVersion: 3, envelope: envelope('C') },
    });
    // Frozen #76 lifecycle: finalize alone does not complete sync.
    const finalized = await finalize();
    expect(finalized.status()).toBe(200);
    expect(await finalized.json()).toMatchObject({
      ack: 'finalize', recordingStatus: 'finalized', syncStatus: 'pending', finalizationAck: true, syncCompleteAck: false,
    });
    expect((await finalize()).status()).toBe(200);
    const syncComplete = () => request.post(`/api/readings/sessions/${sessionId}/sync-complete`, {
      headers: headers(token), data: { deviceId: deviceA },
    });
    const completed = await syncComplete();
    expect(completed.status()).toBe(200);
    expect(await completed.json()).toMatchObject({
      ack: 'sync-complete', recordingStatus: 'finalized', syncStatus: 'complete', finalizationAck: true, syncCompleteAck: true,
    });
    expect((await syncComplete()).status()).toBe(200);
    const immutable = await putDraft(4, 'D');
    expect(immutable.status()).toBe(409);
    expect((await immutable.json()).code).toBe('session-complete');

    const recreate = await create(deviceA);
    expect(recreate.status()).toBe(409);
    expect((await recreate.json()).code).toBe('slot-finalized');
  } finally {
    await database.query('DELETE FROM sessions WHERE account_uid = $1', [account]);
    if (managerSessionId) await database.query('DELETE FROM sessions WHERE id = $1', [managerSessionId]);
  }
});

test.afterAll(async () => database.end());
