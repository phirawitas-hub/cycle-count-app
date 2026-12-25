'use strict';
// The loading picture must never stay on top of a page that has finished loading.
const { test, mock } = require('node:test');
const assert = require('node:assert/strict');
const { productionContext, extractFunction, html } = require('./production-harness.cjs');

const ID = 'page-loading-overlay';

// Just enough of a document: elements in order, found by ID the way a browser does (first match).
function fakeDocument() {
  const make = id => {
    const classes = new Set();
    const element = {
      id, children: [], parentElement: null, style: { setProperty() {} }, textContent: '',
      classList: { add: (...n) => n.forEach(x => classes.add(x)), remove: (...n) => n.forEach(x => classes.delete(x)), contains: x => classes.has(x), toggle: (x, on) => { on ? classes.add(x) : classes.delete(x); } },
      setAttribute() {}, getBoundingClientRect: () => ({ top: 0, right: 100, bottom: 100, left: 0 }), querySelector: () => null,
      appendChild(child) { child.remove(); child.parentElement = element; element.children.push(child); return child; },
      insertAdjacentHTML(_where, markup) { assert.ok(markup.includes(`id="${ID}"`)); element.appendChild(make(ID)); },
      remove() { const list = element.parentElement?.children; if (list) list.splice(list.indexOf(element), 1); element.parentElement = null; },
      get isConnected() { let at = element; while (at.parentElement) at = at.parentElement; return at === root; },
    };
    return element;
  };
  const root = make('html'), body = make('body'), app = make('app');
  root.appendChild(body); body.appendChild(app);
  const walk = (element, out = []) => { element.children.forEach(child => { out.push(child); walk(child, out); }); return out; };
  return { app, make, overlays: () => walk(root).filter(e => e.id === ID), document: { body, documentElement: { clientWidth: 100, clientHeight: 100 },
    getElementById: id => walk(root).find(e => e.id === id) || null,
    querySelector: () => null, querySelectorAll: selector => { assert.ok(selector.includes(ID)); return walk(root).filter(e => e.id === ID); } } };
}

// Small steps, so timers started by other timers run at their own time.
const pass = ms => { for (let step = 0; step < ms; step += 20) mock.timers.tick(20); };

function loader(t, globals = {}) {
  mock.timers.enable({ apis: ['setTimeout', 'setInterval', 'Date'] });
  t.after(() => mock.timers.reset());
  const dom = fakeDocument(), errors = [];
  const page = productionContext(['clearPageLoadingSafetyTimer', 'removePageLoadingVisualImmediately', 'keepOnlyPageLoadingOverlayV292', 'expirePageLoadingVisual',
    'armPageLoadingSafetyTimer', 'setPageLoadingProgress', 'startPageLoadingVisual', 'finishPageLoadingVisual', 'failPageLoadingVisual'], {
    document: dom.document, Q: dom.document.getElementById, uiCopy: th => th, setTimeout, clearTimeout, setInterval, clearInterval, Date,
    requestAnimationFrame: work => setTimeout(work, 16), cancelAnimationFrame: clearTimeout, startUnifiedCatLoader() {}, syncPageLoadingOverlayBounds() {},
    pageLoadingOverlayHtml: () => `<section id="${ID}"></section>`, pageLoadTimeoutForCurrentRoute: () => 45000, PAGE_LOAD_SLOW_NOTICE_MS: 6500,
    renderPageLoadError: error => errors.push(error.code), _activePageRequestController: new AbortController(), _catLoaderShapeRaf: 0, ...globals,
  }, ['_pageLoadingVisualToken', '_pageLoadingVisualTimer', '_pageLoadingSafetyTimer', '_pageLoadingSafetyDeadline', '_pageLoadingSafetyTriggeredToken', '_pageLoadingVisualStartedAt']);
  // render() draws the shell, a new loading picture included, and then starts it.
  const open = () => { dom.app.children.slice().forEach(child => child.remove()); dom.app.appendChild(dom.make(ID)); return page.startPageLoadingVisual({}); };
  return { page, dom, open, errors };
}

const between = [['while the first menu is still loading', null, 300], ['while the finished menu is fading out', 'finish', 100],
  ['just after an error', 'fail', 100], ['while an error is fading out', 'fail', 800], ['long after the first menu', 'finish', 2000]];
for (const [label, end, wait] of between) {
  test(`opening another menu ${label} leaves no loading picture behind`, t => {
    const { page, dom, open, errors } = loader(t);
    const first = open();
    assert.equal(dom.overlays().length, 1);
    pass(500);
    if (end === 'finish') page.finishPageLoadingVisual(first);
    if (end === 'fail') page.failPageLoadingVisual(first);
    pass(wait);
    const second = open();
    assert.equal(dom.overlays().length, 1, 'one picture at a time');
    assert.equal(dom.overlays()[0].classList.contains('is-error'), false);
    page.finishPageLoadingVisual(first); // a late answer of the first menu must not touch the second
    pass(400);
    assert.equal(dom.overlays().length, 1, 'the second menu is still loading');
    page.finishPageLoadingVisual(second);
    pass(400);
    assert.equal(dom.overlays().length, 0, 'finished');
    assert.equal(dom.document.body.classList.contains('page-loading-active'), false);
    pass(120000);
    assert.deepEqual(errors, []);
  });
}

test('a menu that never finishes is ended by the watchdog with one message', t => {
  const { dom, open, errors } = loader(t);
  open(); pass(200); open();
  pass(60000);
  assert.deepEqual(errors, ['PAGE_LOADING_STUCK']);
  assert.equal(dom.overlays().length, 0);
});

test('the sign-in screen removes a loading picture that is still showing; other pages replace theirs themselves', () => {
  const steps = page => {
    const log = [], stop = new Error('the page itself follows'), nothing = () => {};
    const context = productionContext(['render'], { S: { page }, _dashTab: 'summary', _renderRequestSerial: 0, _pendingCountViewportAnchorV128: null,
      updateCountOfflineLauncherV279: nothing, deferNavigationDuringSaveV251: () => false, normalizeRoleNavigation: name => ({ page: name, extra: {} }), home: () => 'login', syncNavigationStateGlobals: nothing, stopWarehouseLayoutLiveSync: nothing,
      teardownCountTouchControls: nothing, removeCountNumericKeypad: nothing, removeCountCalculator: nothing, beginPageRequestScope: () => ({}), syncTabletUiClass: () => false, document: { body: { classList: { toggle: nothing } } },
      removePageLoadingVisualImmediately: () => log.push('picture removed'), paintLogin: () => log.push('sign-in'), paintResetPassword: () => log.push('new password'), uiCopy: () => { throw stop; } });
    try { context.render(); } catch (error) { if (error !== stop) throw error; }
    return log;
  };
  assert.deepEqual(steps('login'), ['picture removed', 'sign-in']); assert.deepEqual(steps('reset-password'), ['picture removed', 'new password']); assert.deepEqual(steps('sv-dash'), []);
});

test('table reads are not repeated by the client library on top of our own retry', async () => {
  const client = { rest: { retry: true }, auth: { onAuthStateChange() {}, getSession: async () => ({ data: { session: null }, error: null }) } }, seen = [];
  const context = productionContext(['boot'], { location: { search: '' }, URLSearchParams, localStorage: { removeItem() {} }, AUTH_STORAGE_KEY: 'a', LEGACY_AUTH_STORAGE_KEYS: [], SUPA_URL: 'https://example.invalid', SUPA_KEY: 'k', sb: null, me: null, S: {},
    supabase: { createClient: (_url, _key, options) => { seen.push(options.global.fetch); return client; } }, supabaseFetchWithTimeout: 'our own', loadPublicBrandingSettings: async () => {}, paintLogin() {}, go: page => seen.push([page, client.rest.retry]),
    Q: () => ({ set innerHTML(text) { throw new Error(text); } }), escapeWmsText: text => text, safeClientErrorMessage: error => String(error?.stack || error) });
  await context.boot(); assert.deepEqual(JSON.parse(JSON.stringify(seen.slice(0, 2))), ['our own', ['login', false]]);
  assert.match(html, /@supabase\/supabase-js@2\.110\.8\/dist\/umd\/supabase\.min\.js/); // the version this was checked against
});
