import assert from 'node:assert/strict';
import { test } from 'node:test';
import { buildDayGrids } from './day-grid.js';
import { buildPrintDocumentHtml } from './print-document.js';
import {
  PrintUnavailableError,
  printStandaloneHtml,
  stripPrintAutoScript,
  type PrintFrameEnv,
} from './print-frame.js';

const NOW = Date.parse('2026-12-20T12:00:00.000Z');
const DAY = '2026-12-07';

function generatedHtml(): string {
  const grids = buildDayGrids([], [], { fromDay: DAY, toDay: DAY }, { nowMs: NOW });
  return buildPrintDocumentHtml(grids);
}

type Listener = () => void;

class FakeWindow {
  printCalls = 0;
  focusCalls = 0;
  closed = false;
  closeCalls = 0;
  throwOnPrint = false;
  written: string[] = [];
  opened = 0;
  private listeners = new Map<string, Listener[]>();
  document = {
    open: () => {},
    write: (html: string) => { this.written.push(html); },
    close: () => {},
  };

  print(): void {
    this.printCalls += 1;
    if (this.throwOnPrint) throw new Error('print unavailable');
  }

  focus(): void {
    this.focusCalls += 1;
  }

  close(): void {
    this.closed = true;
    this.closeCalls += 1;
  }

  addEventListener(type: string, listener: Listener): void {
    const existing = this.listeners.get(type) ?? [];
    existing.push(listener);
    this.listeners.set(type, existing);
  }

  dispatch(type: string): void {
    for (const listener of this.listeners.get(type) ?? []) listener();
  }

  open(): FakeWindow | null {
    this.opened += 1;
    return null;
  }
}

class FakeFrame {
  className = '';
  srcdoc = '';
  style: Record<string, string> = {};
  removed = false;
  contentWindow = new FakeWindow();
  private listeners = new Map<string, Listener[]>();

  setAttribute(): void {}

  addEventListener(type: string, listener: Listener): void {
    const existing = this.listeners.get(type) ?? [];
    existing.push(listener);
    this.listeners.set(type, existing);
  }

  dispatch(type: string): void {
    for (const listener of this.listeners.get(type) ?? []) listener();
  }

  remove(): void {
    this.removed = true;
  }
}

class FakeDocument {
  frame = new FakeFrame();
  appendedFrame = false;
  body = {
    appendChild: () => { this.appendedFrame = true; },
  };
  documentElement = {
    appendChild: () => { this.appendedFrame = true; },
  };

  createElement(): FakeFrame {
    return this.frame;
  }
}

function fakeEnv(options: { loadTimeoutMs?: number; cleanupTimeoutMs?: number } = {}) {
  const doc = new FakeDocument();
  const host = new FakeWindow();
  const env: PrintFrameEnv = {
    document: doc as unknown as Document,
    hostWindow: host as unknown as Window,
    loadTimeoutMs: options.loadTimeoutMs ?? 1_000,
    cleanupTimeoutMs: options.cleanupTimeoutMs ?? 1_000,
  };
  return { doc, host, env };
}

function asPopup(fake: FakeWindow): Window {
  return fake as unknown as Window;
}

async function flushMicrotasks(): Promise<void> {
  await new Promise(resolve => setTimeout(resolve, 0));
}

test('stripPrintAutoScript removes only the generated auto-print script', () => {
  const html = generatedHtml();
  assert.ok(html.includes('window.print()'), 'generated document carries the auto-print script');
  const stripped = stripPrintAutoScript(html);
  assert.ok(!stripped.includes('window.print()'), 'iframe copy must not auto-print a second time');
  assert.equal(stripped.split('\n').length, html.split('\n').length, 'only the script tag line content is removed');
  assert.ok(stripped.startsWith('<!doctype html>'), 'document otherwise unchanged');
  assert.equal(stripPrintAutoScript(stripped), stripped, 'stripping is idempotent');
  assert.equal(stripPrintAutoScript('<p>plain</p>'), '<p>plain</p>', 'documents without the script pass through');
});

test('hidden iframe prints the stripped document and cleans up on afterprint', async () => {
  const { doc, host, env } = fakeEnv();
  const popup = new FakeWindow();
  const html = generatedHtml();
  const printing = printStandaloneHtml(html, { popup: asPopup(popup), env });

  assert.equal(doc.appendedFrame, true, 'iframe appended to the page');
  assert.equal(doc.frame.className, 'temp-print-frame');
  assert.equal(doc.frame.style.width, '0');
  assert.equal(doc.frame.style.height, '0');
  assert.ok(!doc.frame.srcdoc.includes('window.print()'), 'iframe document has no auto-print script');
  assert.ok(doc.frame.srcdoc.includes('TempLog readings'), 'iframe document is the generated document');

  doc.frame.dispatch('load');
  await flushMicrotasks();
  assert.equal(doc.frame.contentWindow.printCalls, 1, 'contentWindow.print() called once');
  assert.equal(popup.closed, true, 'reserve popup closed unused once iframe printing starts');

  doc.frame.contentWindow.dispatch('afterprint');
  assert.equal(await printing, 'iframe');
  assert.equal(doc.frame.removed, true, 'iframe removed after printing');
  assert.equal(host.printCalls, 0, 'host page itself is never printed');
});

test('iframe load timeout falls back to the popup, which auto-closes on afterprint', async () => {
  const { host, env } = fakeEnv({ loadTimeoutMs: 20 });
  const popup = new FakeWindow();
  const html = generatedHtml();
  const via = await printStandaloneHtml(html, { popup: asPopup(popup), env });

  assert.equal(via, 'popup');
  assert.equal(popup.written.length, 1, 'document written to the popup once');
  assert.ok(popup.written[0].includes('window.print()'), 'popup document keeps its auto-print script');
  assert.equal(popup.closed, false, 'popup stays open until printing finishes');
  popup.dispatch('afterprint');
  assert.equal(popup.closed, true, 'popup auto-closes on afterprint');
  assert.equal(host.opened, 0, 'no fresh popup needed when the reserve popup is usable');
});

test('iframe print() throwing falls back to the popup', async () => {
  const { doc, env } = fakeEnv();
  const popup = new FakeWindow();
  doc.frame.contentWindow.throwOnPrint = true;
  const printing = printStandaloneHtml(generatedHtml(), { popup: asPopup(popup), env });
  doc.frame.dispatch('load');

  assert.equal(await printing, 'popup');
  assert.equal(doc.frame.removed, true, 'failed iframe removed');
  assert.equal(popup.written.length, 1, 'document written to the popup');
});

test('no iframe and no popup surfaces a PrintUnavailableError', async () => {
  const { env } = fakeEnv({ loadTimeoutMs: 20 });
  await assert.rejects(
    printStandaloneHtml(generatedHtml(), { popup: null, env }),
    (error: unknown) => error instanceof PrintUnavailableError,
  );
});
