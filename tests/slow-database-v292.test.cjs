'use strict';
// When the single read keeps running out of time, the page says so, stops asking, and offers to read page by page.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { productionContext } = require('./production-harness.cjs');

const timeout = extra => Object.assign(new Error('canceling statement due to statement timeout'), { code: '57014', ...extra });
function dashboard(outcomes) {
  const screen = { innerHTML: '' }, labels = { 'vespa-loader-title': {}, 'vespa-loader-subtitle': {} }, log = { loads: 0, refreshes: 0, waits: 0 };
  const context = productionContext(['loadSvDashWithRecoveryV270', 'isStatementTimeoutErrorV264', 'renderDashboardDeferredV265', 'loadDashboardInPagesV292', 'updateDashboardSlowLoadingV292', 'updateDashboardTimeoutLoadingV264', 'activateDashboardTimeoutFallbackV264'], {
    S: { page: 'sv-dash', _dashTab: 'tracker', _dashSid: 'session-1' }, _dashTab: 'tracker', _activePageRequestController: new AbortController(), cnt: () => screen, Q: id => labels[id] || null, uiCopy: th => th,
    updateDashboardNavigationUi() {}, waitForDashboardRetryV265: async () => { log.waits++; }, refreshDashboardData: () => { log.refreshes++; },
    loadSvDashCoreV262: async () => { const next = outcomes[Math.min(log.loads++, outcomes.length - 1)]; if (typeof next === 'function') return next(context); if (next) throw next; return 'shown'; },
  }, ['_pagedManagementReadV292', '_dashboardLegacyPageSizeV264', '_dashboardTimeoutRetryCountV264']);
  const value = name => require('node:vm').runInContext(name, context);
  return { context, screen, labels, log, value };
}

test('a single read that times out twice ends in a card with both choices, and does not slow later page reads', async () => {
  const { context, screen, labels, log, value } = dashboard([timeout({ _packedReadTimeoutV292: true })]);
  assert.equal((await context.loadSvDashWithRecoveryV270()).deferred, true);
  assert.equal(log.loads, 2); assert.equal(log.waits, 1); // one automatic retry, then it waits for the user
  assert.match(labels['vespa-loader-title'].textContent, /ฐานข้อมูลตอบช้ากว่าปกติ/);
  assert.match(screen.innerHTML, /onclick="refreshDashboardData\(\)"/); assert.match(screen.innerHTML, /onclick="loadDashboardInPagesV292\(\)"/);
  assert.equal(value('_dashboardLegacyPageSizeV264'), 1000);
  context.loadDashboardInPagesV292();
  assert.equal(value('_pagedManagementReadV292'), 'session-1'); assert.equal(log.refreshes, 1);
});

test('page reads that time out get smaller pages, and their card does not offer page reads again', async () => {
  const { context, screen, log, value } = dashboard([timeout()]);
  await context.loadSvDashWithRecoveryV270();
  assert.equal(log.loads, 2); assert.equal(value('_dashboardLegacyPageSizeV264'), 100);
  assert.match(screen.innerHTML, /refreshDashboardData/); assert.doesNotMatch(screen.innerHTML, /loadDashboardInPagesV292/);
});

test('the choice to read page by page lasts for one load, and is kept when the user only left the menu', async () => {
  for (const [outcome, left] of [[null, ''], [timeout(), ''], [new Error('denied'), ''], [context => { context._activePageRequestController = new AbortController(); throw new Error('aborted'); }, 'session-1']]) {
    const { context, value } = dashboard([outcome]);
    context.loadDashboardInPagesV292();
    await context.loadSvDashWithRecoveryV270().catch(() => {});
    assert.equal(value('_pagedManagementReadV292'), left);
  }
});

test('only the chosen Session is read page by page, without asking the database for the single read', async () => {
  const asked = [], messages = [];
  const context = productionContext(['loadManagementBundleV263', 'managementCacheKeyV263'], {
    _managementRpcMissingV263: false, _activePageRequestController: new AbortController(), me: { id: 'u' }, prof: { role: 'admin' }, S: { page: 'sv-dash' }, APP_BUILD_ID: 'v2-92', _managementRawCacheV263: new Map(),
    _lastManagementCallOutcomeV291: null, _pagedManagementReadV292: 'session-1', updateDashboardTimeoutLoadingV264: attempt => messages.push(attempt),
    readManagementWireV292: async p => { asked.push(p); throw new Error('stop'); }, sb: { rpc: (name, p) => { asked.push(p); throw new Error('stop'); } },
  });
  assert.equal(await context.loadManagementBundleV263('session-1', 'tracker'), null);
  assert.equal(asked.length, 0); assert.equal(context._lastManagementCallOutcomeV291.outcome, 'timeout-fallback'); assert.deepEqual(messages, [1]);
  await assert.rejects(context.loadManagementBundleV263('session-2', 'tracker')); assert.equal(asked.length, 1);
  await assert.rejects(context.loadManagementBundleV263('session-1', 'tracker', { locationId: 'l1' })); assert.equal(asked.length, 2); // one Location is always small
});
