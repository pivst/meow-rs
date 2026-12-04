const { test: base, expect } = require('@playwright/test');
const fs = require('node:fs');
const path = require('node:path');
const html = fs.readFileSync(path.join(__dirname, '../../crates/meow-api/static/index.html'), 'utf8');
const origin = 'http://dashboard.test';

// Load the actual shipped HTML in Chromium. All controller traffic is isolated
// from the user's running proxy and captured for request-contract assertions.
const test = base.extend({
  dashboard: async ({ page }, use) => {
    const state = {
      mode: 'rule', groups: [], subscriptions: [], rules: [], requests: [],
      sockets: [], closedSockets: [], errors: [], failures: new Map(),
      proxies: { DIRECT: {}, REJECT: {}, 'Node A': {}, 'Node B': {} },
    };
    page.on('pageerror', error => state.errors.push(error.message));
    await page.routeWebSocket(`${origin.replace('http:', 'ws:')}/traffic*`, socket => {
      state.sockets.push(socket);
      socket.onClose(() => state.closedSockets.push(socket));
      socket.send(JSON.stringify({ up: 1024, down: 2048 }));
    });
    await page.route('**/*', async route => {
      const request = route.request();
      const url = new URL(request.url());
      if (url.origin !== origin) throw new Error(`Unexpected external request: ${url.origin}`);
      if (url.pathname === '/ui') return route.fulfill({ contentType: 'text/html', body: html });
      const method = request.method();
      const body = request.postDataJSON();
      const endpoint = url.pathname;
      state.requests.push({ endpoint, method, body, headers: request.headers() });
      if (state.handle && await state.handle(route, { endpoint, method, body })) return;
      const fail = state.failures.get(endpoint);
      if (fail) return route.fulfill({ status: fail, body: 'Controller request rejected' });
      let result;
      if (endpoint === '/configs') {
        if (method === 'PATCH') state.mode = body.mode;
        result = { mode: state.mode, 'mixed-port': 7890, 'external-controller': '127.0.0.1:9090' };
      } else if (endpoint === '/connections') result = { connections: [{ id: 'one' }] };
      else if (endpoint === '/traffic') {
        // Never produce a finite JSON response: this catches the original
        // dashboard regression even if it is reintroduced alongside WebSockets.
        return;
      } else if (endpoint === '/proxies') result = { proxies: state.proxies };
      else if (endpoint === '/api/proxy-groups') {
        if (method === 'POST') state.groups.push({ ...body, now: body.proxies[0] });
        result = state.groups;
      } else if (endpoint.startsWith('/api/proxy-groups/')) {
        const selecting = endpoint.endsWith('/select');
        const name = decodeURIComponent(endpoint.slice('/api/proxy-groups/'.length).replace(/\/select$/, ''));
        if (selecting) state.groups.find(group => group.name === name).now = body.name;
        else state.groups = state.groups.filter(group => group.name !== name);
      } else if (endpoint === '/api/subscriptions') {
        if (method === 'POST') {
          const sub = { ...body, proxy_count: 2, group_count: 1, rule_count: 1, last_updated: 1 };
          state.subscriptions.push(sub);
          result = sub;
        } else result = state.subscriptions;
      } else if (endpoint.startsWith('/api/subscriptions/')) {
        const name = decodeURIComponent(endpoint.slice('/api/subscriptions/'.length).replace(/\/refresh$/, ''));
        if (method === 'DELETE') state.subscriptions = state.subscriptions.filter(sub => sub.name !== name);
        else result = { proxy_count: 2, group_count: 1, rule_count: 1 };
      } else if (endpoint === '/rules') {
        if (method === 'POST') state.rules = body.rules.map(raw => {
          const [type, ...parts] = raw.split(',');
          const proxy = parts.pop();
          return { type, payload: parts.join(','), proxy };
        });
        result = { rules: state.rules };
      } else if (endpoint === '/rules/append' && method === 'POST') {
        const [type, ...parts] = body.rule.split(',');
        const proxy = parts.pop();
        state.rules.push({ type, payload: parts.join(','), proxy });
      } else if (endpoint === '/rules/reorder') {
        const [rule] = state.rules.splice(body.from, 1);
        state.rules.splice(body.to, 0, rule);
      } else if (endpoint.startsWith('/rules/') && method === 'DELETE') {
        state.rules.splice(Number(endpoint.slice('/rules/'.length)), 1);
      } else if (endpoint !== '/api/config/save') throw new Error(`Unhandled endpoint: ${method} ${endpoint}`);
      return result === undefined ? route.fulfill({ status: 204 }) : route.fulfill({ json: result });
    });
    state.open = () => page.goto(`${origin}/ui`);
    state.tab = name => page.locator('nav').getByRole('button', { name, exact: true }).click();
    state.mutations = () => state.requests.filter(request => request.method !== 'GET');
    await use(state);
    expect(state.errors).toEqual([]);
  },
});

test('overview renders while HTTP traffic never ends and keeps one live socket', async ({ page, dashboard: d }) => {
  await d.open();
  await expect(page.locator('#listeners-info')).toContainText('7890');
  await expect(page.locator('#mode-selector .active')).toHaveText('Rule');
  await expect(page.locator('#stat-connections')).toHaveText('1');
  await expect(page.locator('#stat-download')).toHaveText('2.0 KB');
  d.sockets[0].send(JSON.stringify({ up: 4096, down: 8192 }));
  await expect(page.locator('#stat-upload')).toHaveText('4.0 KB');
  await expect.poll(() => d.requests.filter(r => r.endpoint === '/connections').length).toBeGreaterThan(1);
  expect(d.sockets).toHaveLength(1);
  expect(d.requests.filter(r => r.endpoint === '/traffic')).toHaveLength(0);
});

test('all tabs load their empty states and mode changes reach the controller', async ({ page, dashboard: d }) => {
  await d.open();
  for (const [tab, empty] of [['Proxies', '#proxy-selector-empty'], ['Subscriptions', '#sub-empty'], ['Proxy Groups', '#group-empty'], ['Rules', '#rules-empty']]) {
    await d.tab(tab);
    await expect(page.locator(empty)).toBeVisible();
    await expect(page.locator('main > div:visible')).toHaveCount(1);
  }
  await d.tab('Overview');
  await page.getByRole('button', { name: 'Global', exact: true }).click();
  await expect(page.locator('#mode-selector .active')).toHaveText('Global');
  expect(d.mutations()).toContainEqual(expect.objectContaining({ endpoint: '/configs', method: 'PATCH', body: { mode: 'global' } }));
});

test('API errors are visible and updating the secret authenticates HTTP and WebSocket', async ({ page, dashboard: d }) => {
  d.failures.set('/configs', 401);
  await d.open();
  await expect(page.locator('#toast')).toContainText('Failed to load overview: Authentication failed (HTTP 401)');
  d.failures.clear();
  const secret = 'test & ? token';
  await page.locator('#api-secret').fill(secret);
  await page.locator('#api-secret').blur();
  await expect(page.locator('#listeners-info')).toContainText('7890');
  await expect.poll(() => d.sockets.length).toBe(2);
  expect(new URL(d.sockets[1].url()).searchParams.get('token')).toBe(secret);
  expect(d.requests.filter(r => r.endpoint === '/configs').at(-1).headers.authorization).toBe(`Bearer ${secret}`);
  await expect.poll(() => d.closedSockets.length).toBe(1);
  await page.reload();
  await expect(page.locator('#api-secret')).toHaveValue(secret);
});

test('a dropped traffic socket reconnects and resumes updates', async ({ page, dashboard: d }) => {
  await d.open();
  await expect(page.locator('#stat-upload')).toHaveText('1.0 KB');
  d.sockets[0].close({ code: 1011, reason: 'test disconnect' });
  await expect.poll(() => d.sockets.length).toBe(2);
  d.sockets[1].send(JSON.stringify({ up: 16384, down: 0 }));
  await expect(page.locator('#stat-upload')).toHaveText('16.0 KB');
});

test('proxy groups start collapsed and expand independently with mouse and keyboard', async ({ page, dashboard: d }) => {
  const members = Array.from({ length: 200 }, (_, i) => `Node ${i}`);
  d.groups = ['select', 'url-test', 'fallback'].map(type => ({
    name: type, type, proxies: members, now: members[0],
  }));
  await d.open();
  await d.tab('Proxies');
  const cards = page.locator('#proxy-groups-selector .group-card');
  await expect(cards).toHaveCount(3);
  for (const card of await cards.all()) {
    await expect(card).not.toHaveAttribute('open');
    await expect(card.locator('.group-count')).toHaveText('200 members');
    await expect(card.locator('.group-current')).toHaveText('current: Node 0');
    await expect(card.locator('.proxy-grid')).toBeHidden();
  }
  await cards.nth(0).locator('summary').click();
  await expect(cards.nth(0).locator('.proxy-grid')).toBeVisible();
  await cards.nth(1).locator('summary').focus();
  await page.keyboard.press('Enter');
  await expect(cards.nth(1).locator('.proxy-grid')).toBeVisible();
  await expect(cards.nth(0).locator('.proxy-grid')).toBeVisible();
  await expect(cards.nth(2).locator('.proxy-grid')).toBeHidden();
  await cards.nth(1).locator('.proxy-item').first().click();
  await expect(cards.nth(1).locator('.proxy-grid')).toBeVisible();
  await cards.nth(1).locator('summary').focus();
  await page.keyboard.press('Space');
  await expect(cards.nth(1).locator('.proxy-grid')).toBeHidden();
  await cards.nth(0).locator('summary').click();
  await expect(cards.nth(0).locator('.proxy-grid')).toBeHidden();
  expect(d.mutations()).toHaveLength(0);
});

test('expansion follows group names across tab reloads but resets on page reload', async ({ page, dashboard: d }) => {
  d.groups = ['First', 'Second'].map(name => ({ name, type: 'select', proxies: ['Node A'], now: 'Node A' }));
  await d.open();
  await d.tab('Proxies');
  const cards = page.locator('#proxy-groups-selector .group-card');
  const first = cards.filter({ has: page.locator('strong', { hasText: 'First' }) });
  await first.locator('summary').click();
  await expect(first.locator('.proxy-grid')).toBeVisible();
  await d.tab('Overview');
  d.groups.reverse();
  d.groups.push({ name: 'New', type: 'select', proxies: [], now: null });
  await d.tab('Proxies');
  await expect(cards).toHaveCount(3);
  await expect(first.locator('.proxy-grid')).toBeVisible();
  await expect(cards.first()).not.toHaveAttribute('open');
  await expect(cards.last()).not.toHaveAttribute('open');
  await expect(cards.last().locator('.group-count')).toHaveText('0 members');
  await first.locator('summary').click();
  await d.tab('Overview');
  await d.tab('Proxies');
  await expect(first.locator('.proxy-grid')).toBeHidden();
  await first.locator('summary').click();
  await expect(first.locator('.proxy-grid')).toBeVisible();
  // Removing a group also retires its expansion state.
  const removed = d.groups.splice(1, 1)[0];
  await page.evaluate(() => loadProxySelector());
  await expect(cards).toHaveCount(2);
  d.groups.push(removed);
  await page.evaluate(() => loadProxySelector());
  await expect(first).not.toHaveAttribute('open');
  await first.locator('summary').click();
  await expect(first.locator('.proxy-grid')).toBeVisible();
  await page.reload();
  await d.tab('Proxies');
  await expect(cards).toHaveCount(3);
  await expect(page.locator('#proxy-groups-selector details[open]')).toHaveCount(0);
  expect(d.mutations()).toHaveLength(0);
});

for (const width of [1512, 1280, 768, 641, 640, 600, 375, 320]) {
  test(`proxy groups use two equal columns without stretching collapsed neighbours at ${width}px`, async ({ page, dashboard: d }) => {
    await page.setViewportSize({ width, height: 900 });
    const members = Array.from({ length: 20 }, (_, i) => `Node ${i}`);
    d.groups = Array.from({ length: 3 }, (_, i) => ({
      name: `Group ${i}`, type: 'select', proxies: members, now: members[0],
    }));
    await d.open();
    await d.tab('Proxies');
    const cards = page.locator('#proxy-groups-selector .group-card');
    await expect(cards).toHaveCount(3);
    const [left, right, next] = await Promise.all([0, 1, 2].map(i => cards.nth(i).boundingBox()));
    expect(left.y).toBeCloseTo(right.y);
    expect(left.width).toBeCloseTo(right.width);
    expect(right.x).toBeGreaterThanOrEqual(left.x + left.width);
    expect(next.x).toBeCloseTo(left.x);
    expect(next.y).toBeGreaterThanOrEqual(left.y + left.height);
    await cards.first().locator('summary').click();
    await expect(cards.first().locator('.proxy-grid')).toBeVisible();
    await expect(cards.nth(1).locator('.proxy-grid')).toBeHidden();
    expect((await cards.nth(1).boundingBox()).height).toBeCloseTo(right.height);
    expect((await cards.first().boundingBox()).height).toBeGreaterThan(left.height);
    await cards.first().locator('.proxy-item').filter({ hasText: /^Node 1$/ }).click();
    await expect(cards.first().locator('.group-current')).toHaveText('current: Node 1');
    await cards.first().locator('summary').click();
    await expect(cards.first().locator('.proxy-grid')).toBeHidden();
    expect((await cards.first().boundingBox()).height).toBeCloseTo(left.height);
    expect(d.mutations()).toHaveLength(1);
    expect(await page.locator('#proxy-groups-selector').evaluate(el => el.scrollWidth <= el.clientWidth)).toBe(true);
  });
}

for (const width of [600, 360]) {
  test(`proxy groups stay two columns inside a ${width}px LuCI-style iframe`, async ({ page, dashboard: d }) => {
    await page.setViewportSize({ width: 1512, height: 982 });
    d.groups = ['First', 'Second', 'Third'].map(name => ({
      name, type: 'select', proxies: ['Node A', 'Node B'], now: 'Node A',
    }));
    // Use the upstream LuCI iframe sizing contract, not the outer window's width.
    await page.route(origin + '/host', route => route.fulfill({
      contentType: 'text/html',
      body: `<!doctype html><html><body style="margin:0;padding:24px"><div id="panel" style="width:${width}px"><iframe src="/ui" style="width:100%;min-height:75vh;border:none;border-radius:3px;background:#0f1923"></iframe></div></body></html>`,
    }));
    await page.goto(origin + '/host');
    const frame = page.frameLocator('iframe');
    await frame.locator('nav').getByRole('button', { name: 'Proxies', exact: true }).click();
    const cards = frame.locator('#proxy-groups-selector .group-card');
    await expect(cards).toHaveCount(3);
    const [left, right] = await Promise.all([0, 1].map(i => cards.nth(i).boundingBox()));
    expect(left.y).toBeCloseTo(right.y);
    expect(left.width).toBeCloseTo(right.width);
    expect(right.x).toBeGreaterThanOrEqual(left.x + left.width);
    await cards.first().locator('summary').click();
    await expect(cards.first().locator('.proxy-grid')).toBeVisible();
    await cards.first().locator('.proxy-item').filter({ hasText: 'Node B' }).click();
    await expect(cards.first().locator('.group-current')).toHaveText('current: Node B');
    expect(await cards.first().evaluate(el => el.scrollWidth <= el.clientWidth)).toBe(true);
    // A narrower host panel must neither reset expansion nor switch to one column.
    await page.locator('#panel').evaluate((el, value) => { el.style.width = value + 'px'; }, width - 40);
    await expect(cards.first().locator('.proxy-grid')).toBeVisible();
    const [resizedLeft, resizedRight] = await Promise.all([0, 1].map(i => cards.nth(i).boundingBox()));
    expect(resizedLeft.y).toBeCloseTo(resizedRight.y);
    expect(resizedRight.x).toBeGreaterThanOrEqual(resizedLeft.x + resizedLeft.width);
    expect(await cards.first().evaluate(el => el.scrollWidth <= el.clientWidth)).toBe(true);
    expect(d.mutations()).toHaveLength(1);
  });
}

test('collapsed headers fit a narrow screen even with long group and current names', async ({ page, dashboard: d }) => {
  await page.setViewportSize({ width: 375, height: 812 });
  d.groups = [{ name: 'Group'.repeat(40), type: 'select', proxies: ['Node'.repeat(50)], now: 'Node'.repeat(50) }];
  await d.open();
  await d.tab('Proxies');
  const card = page.locator('#proxy-groups-selector .group-card');
  await expect(card.locator('.group-current')).toBeVisible();
  expect(await card.evaluate(el => el.scrollWidth <= el.clientWidth)).toBe(true);
  await card.locator('summary').click();
  await expect(card.locator('.proxy-grid')).toBeVisible();
  expect(await card.evaluate(el => el.scrollWidth <= el.clientWidth)).toBe(true);
});

test('selection errors keep the group open and preserve the current selection', async ({ page, dashboard: d }) => {
  d.groups = [{ name: 'Test', type: 'select', proxies: ['Node A', 'Node B'], now: 'Node A' }];
  await d.open();
  await d.tab('Proxies');
  const card = page.locator('#proxy-groups-selector .group-card');
  await card.locator('summary').click();
  d.failures.set('/api/proxy-groups/Test/select', 500);
  await card.locator('.proxy-item').filter({ hasText: 'Node B' }).click();
  await expect(page.locator('#toast')).toContainText('Failed: Request rejected (HTTP 500)');
  await expect(card.locator('.proxy-grid')).toBeVisible();
  await expect(card.locator('.proxy-item.selected')).toHaveText('Node A');
  await expect(card.locator('.group-current')).toHaveText('current: Node A');
});

test('proxy names render as text and selection uses encoded group names', async ({ page, dashboard: d }) => {
  const name = 'Group / " <b>special</b>';
  const proxy = '<img src=x onerror="throw Error(1)">';
  d.groups.push({ name, type: 'select', proxies: ['Node A', proxy], now: 'Node A' });
  await d.open();
  await d.tab('Proxies');
  await expect(page.locator('.group-header strong')).toHaveText(name);
  await expect(page.locator('#proxy-groups-selector img, #proxy-groups-selector b')).toHaveCount(0);
  await page.locator('.group-header').click();
  await page.locator('.proxy-item').filter({ hasText: proxy }).click();
  await expect(page.locator('.proxy-item.selected')).toHaveText(proxy);
  await expect(page.locator('.proxy-grid')).toBeVisible();
  await page.locator('.group-header').click();
  await expect(page.locator('.proxy-grid')).toBeHidden();
  await expect(page.locator('.group-current')).toHaveText('current: ' + proxy);
  await expect(page.locator('#proxy-groups-selector img, #proxy-groups-selector b')).toHaveCount(0);
  expect(d.mutations()).toContainEqual(expect.objectContaining({ endpoint: `/api/proxy-groups/${encodeURIComponent(name)}/select`, method: 'PUT', body: { name: proxy } }));
});

test('subscriptions validate inputs, add, refresh, and confirm deletion', async ({ page, dashboard: d }) => {
  await d.open();
  await d.tab('Subscriptions');
  await page.locator('#tab-subscriptions').getByRole('button', { name: 'Add', exact: true }).click();
  await expect(page.locator('#toast')).toHaveText('Name and URL required');
  expect(d.mutations()).toHaveLength(0);
  await page.locator('#sub-name').fill('Test / Feed');
  await page.locator('#sub-url').fill('https://example.test/sub');
  await page.locator('#sub-interval').fill('3600');
  await page.locator('#tab-subscriptions').getByRole('button', { name: 'Add', exact: true }).click();
  await expect(page.locator('#sub-list tr')).toHaveCount(1);
  expect(d.mutations()[0].body).toEqual({ name: 'Test / Feed', url: 'https://example.test/sub', interval: 3600 });
  await page.getByRole('button', { name: 'Refresh', exact: true }).click();
  await expect(page.locator('#toast')).toContainText('Refreshed: 2 proxies');
  page.once('dialog', dialog => dialog.dismiss());
  await page.locator('#sub-list').getByRole('button', { name: 'Delete' }).click();
  expect(d.mutations().filter(r => r.method === 'DELETE')).toHaveLength(0);
  page.once('dialog', dialog => dialog.accept());
  await page.locator('#sub-list').getByRole('button', { name: 'Delete' }).click();
  await expect(page.locator('#sub-empty')).toBeVisible();
  expect(d.mutations().at(-1).endpoint).toBe('/api/subscriptions/Test%20%2F%20Feed');
});

test('groups validate members, create, and delete through the UI', async ({ page, dashboard: d }) => {
  await d.open();
  await d.tab('Proxy Groups');
  await page.locator('#grp-name').fill('Test Group');
  await page.getByRole('button', { name: 'Create', exact: true }).click();
  await expect(page.locator('#toast')).toHaveText('Select at least one proxy');
  expect(d.mutations()).toHaveLength(0);
  await page.locator('#grp-proxies').selectOption(['Node A', 'Node B']);
  await page.getByRole('button', { name: 'Create', exact: true }).click();
  await expect(page.locator('#group-list')).toContainText('Test Group');
  expect(d.mutations()[0].body).toEqual({ name: 'Test Group', type: 'select', proxies: ['Node A', 'Node B'] });
  page.once('dialog', dialog => dialog.accept());
  await page.locator('#group-list').getByRole('button', { name: 'Delete' }).click();
  await expect(page.locator('#group-empty')).toBeVisible();
});

test('rules add MATCH without payload, filter, reorder, and delete original indices', async ({ page, dashboard: d }) => {
  d.rules = [{ type: 'DOMAIN', payload: 'example.test', proxy: 'DIRECT' }, { type: 'DOMAIN', payload: 'other.test', proxy: 'REJECT' }];
  await d.open();
  await d.tab('Rules');
  await expect(page.locator('#rules-list .rule-row')).toHaveCount(2);
  await page.locator('#rule-type').selectOption('MATCH');
  await page.locator('#rule-target').selectOption('DIRECT');
  await page.locator('#tab-rules').getByRole('button', { name: 'Add', exact: true }).click();
  await expect(page.locator('#rules-list .rule-row')).toHaveCount(3);
  expect(d.mutations()[0]).toEqual(expect.objectContaining({ endpoint: '/rules/append', body: { rule: 'MATCH,DIRECT' } }));
  await page.locator('.rule-row').nth(2).dragTo(page.locator('.rule-row').nth(0));
  await expect(page.locator('.rule-row').first()).toContainText('MATCH,DIRECT');
  expect(d.mutations()).toContainEqual(expect.objectContaining({ endpoint: '/rules/reorder', body: { from: 2, to: 0 } }));
  await page.locator('#rules-search').fill('OTHER.TEST');
  await expect(page.locator('.rule-row')).toHaveCount(1);
  await page.locator('.rule-row button').click();
  await expect(page.locator('#rules-count')).toHaveText('2');
  expect(d.mutations().at(-1).endpoint).toBe('/rules/2');
});

test('failed mutations preserve form values and save reports success and failure', async ({ page, dashboard: d }) => {
  await d.open();
  await d.tab('Subscriptions');
  d.failures.set('/api/subscriptions', 500);
  await page.locator('#sub-name').fill('Retry me');
  await page.locator('#sub-url').fill('https://example.test/sub');
  await page.locator('#tab-subscriptions').getByRole('button', { name: 'Add', exact: true }).click();
  await expect(page.locator('#toast')).toContainText('Failed: Request rejected (HTTP 500)');
  await expect(page.locator('#sub-name')).toHaveValue('Retry me');
  await page.getByRole('button', { name: 'Save Config' }).click();
  await expect(page.locator('#toast')).toHaveText('Config saved to disk');
  d.failures.set('/api/config/save', 500);
  await page.getByRole('button', { name: 'Save Config' }).click();
  await expect(page.locator('#toast')).toContainText('Save failed: Request rejected (HTTP 500)');
});


test('traffic and connections have independent freshness after failure and recovery', async ({ page, dashboard: d }) => {
  await d.open();
  await expect(page.locator('#traffic-status')).toHaveText('Live');
  await expect(page.locator('#connections-status')).toHaveText('Live');
  d.failures.set('/connections', 503);
  await expect(page.locator('#connections-status')).toContainText('Stale');
  await expect(page.locator('#stat-connections')).toHaveText('1');
  await expect(page.locator('#traffic-status')).toHaveText('Live');
  d.sockets[0].send('invalid-private-payload');
  await expect(page.locator('#traffic-status')).toContainText('Stale');
  d.sockets[0].send(JSON.stringify({up: 4096, down: 8192}));
  await expect(page.locator('#traffic-status')).toHaveText('Live');
  d.failures.clear();
  await expect(page.locator('#connections-status')).toHaveText('Live');
  d.sockets[0].close({ code: 1011 });
  await expect(page.locator('#traffic-status')).toContainText('Stale');
  await expect(page.locator('#stat-upload')).toHaveText('4.0 KB');
  await expect.poll(() => d.sockets.length).toBe(2);
  await expect(page.locator('#traffic-status')).toHaveText('Live');
});

test('a pending group selection prevents a second engine write but not other groups', async ({ page, dashboard: d }) => {
  d.groups = ['one', 'two'].map(name => ({ name, type: 'select', proxies: ['A', 'B', 'C'], now: 'C' }));
  let release;
  const gate = new Promise(resolve => release = resolve);
  d.handle = async (route, r) => {
    if (r.endpoint === '/api/proxy-groups/one/select' && r.body.name === 'A') await gate;
    return false;
  };
  await d.open(); await d.tab('Proxies');
  const cards = page.locator('#proxy-groups-selector .group-card');
  await cards.nth(0).locator('summary').click();
  await cards.nth(1).locator('summary').click();
  await cards.nth(0).locator('[data-proxy="A"]').click();
  await expect.poll(() => d.mutations().length).toBe(1);
  await cards.nth(0).locator('[data-proxy="B"]').dispatchEvent('click');
  await cards.nth(1).locator('[data-proxy="B"]').click();
  await expect.poll(() => d.groups[1].now).toBe('B');
  expect(d.mutations().filter(r => r.endpoint === '/api/proxy-groups/one/select')).toHaveLength(1);
  expect(d.groups[0].now).toBe('C');
  release();
  await expect(cards.nth(0).locator('.selected')).toHaveText('A');
  expect(d.groups.map(g => g.now)).toEqual(['A', 'B']);
});

test('late group reads cannot replace a confirmed selection', async ({ page, dashboard: d }) => {
  d.groups = [{ name: 'one', type: 'select', proxies: ['A', 'B'], now: 'A' }];
  await d.open(); await d.tab('Proxies');
  await page.locator('.group-card summary').click();
  let release;
  const gate = new Promise(resolve => release = resolve);
  let held = false;
  d.handle = async (route, r) => {
    if (!held && r.endpoint === '/api/proxy-groups' && r.method === 'GET') {
      held = true; const snapshot = structuredClone(d.groups);
      await gate; await route.fulfill({json: snapshot}); return true;
    }
    return false;
  };
  await page.evaluate(() => { void loadProxySelector(); });
  await expect.poll(() => held).toBe(true);
  await page.locator('[data-proxy="B"]').click();
  await expect.poll(() => d.groups[0].now).toBe('B');
  release();
  await expect(page.locator('.group-current')).toHaveText('current: B');
  await expect(page.locator('.selected')).toHaveText('B');
});

for (const failure of [404, 503, 'invalid', 'timeout']) {
  test(`subscription refresh ${failure} retains last good data and gives safe feedback`, async ({ page, dashboard: d }) => {
    d.subscriptions = [{name: 'fixture', url: 'https://example.test/sub', proxy_count: 7, group_count: 2, rule_count: 3, last_updated: 1}];
    d.handle = async (route, r) => {
      if (!r.endpoint.endsWith('/refresh')) return false;
      if (failure === 'timeout') { await route.abort('timedout'); return true; }
      await route.fulfill(failure === 'invalid' ? {status: 200, body: '{private-secret'} : {status: failure, body: 'https://private.test/?token=private-secret'});
      return true;
    };
    await d.open(); await d.tab('Subscriptions');
    await page.getByRole('button', {name: 'Refresh', exact: true}).click();
    await expect(page.locator('#toast')).toContainText('last valid configuration');
    await expect(page.locator('#toast')).not.toContainText('private-secret');
    await expect(page.locator('#sub-list')).toContainText('7');
    d.handle = null;
    await page.getByRole('button', {name: 'Refresh', exact: true}).click();
    await expect(page.locator('#toast')).toContainText('Refreshed');
  });
}


test('silent controller requests finish at the deadline and freshness recovers only with valid data', async ({ page, dashboard: d }) => {
  await page.clock.install();
  await d.open();
  await expect(page.locator('#connections-status')).toHaveText('Live');
  d.handle = async (route, r) => r.endpoint === '/connections';
  await page.clock.fastForward(2000);
  await expect.poll(() => d.requests.filter(r => r.endpoint === '/connections').length).toBeGreaterThan(1);
  await page.clock.fastForward(11000);
  await expect(page.locator('#connections-status')).toContainText('Stale');
  await expect(page.locator('#traffic-status')).toContainText('Stale');
  await expect(page.locator('#controller-status')).toContainText('unavailable');
  await expect(page.locator('#stat-connections')).toHaveText('1');
  d.handle = null;
  await page.clock.fastForward(2000);
  await expect(page.locator('#connections-status')).toHaveText('Live');
  await expect(page.locator('#traffic-status')).toContainText('Stale');
  d.sockets[0].send(JSON.stringify({up: 2, down: 4}));
  await expect(page.locator('#traffic-status')).toHaveText('Live');
  await expect(page.locator('#controller-status')).toContainText('node health not checked');
});
