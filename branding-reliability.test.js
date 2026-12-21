const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');

const html = fs.readFileSync(require('node:path').join(__dirname, 'feed-generator.html'), 'utf8');
function extract(from, to) { return html.slice(html.indexOf(from), html.indexOf(to)); }

test('creating a new source clears the previous source publication and objects', () => {
  const generated = { dataset: { url: 'https://x/f/old.php' } };
  const name = { value: 'Старый фид' };
  const state = {
    objects: [{ externalId: 'old' }], originalObjects: [{ externalId: 'old' }],
    activeSourceId: 'old', sourceEditorMode: 'edit', sourceSelectionAcknowledged: true, brandLayoutsDirty: true,
    appState: { feedUrl: 'https://x/old.xml', feedName: 'Старый фид', generatedLink: 'https://x/f/old.php', generatedFeedId: 'old' },
    hasActiveSource: () => true, persistActiveSourceWorkspace() {}, localStorage: { removeItem() {} },
    sessionStorage: { removeItem() {} }, activeSourceStorageKey: 'active', sourceSelectionSessionKey: 'session',
    document: { querySelector: selector => selector === '#generatedLink' ? generated : selector === '#feedName' ? name : null },
    renderAll() {}, setLoadStatus() {}
  };
  vm.createContext(state);
  vm.runInContext(extract('    function startNewSourceDraft()', '    function loadChangeLog()'), state);
  state.startNewSourceDraft();
  assert.equal(state.appState.generatedLink, '');
  assert.equal(state.appState.generatedFeedId, '');
  assert.equal(generated.dataset.url, '');
  assert.equal(name.value, '');
  assert.equal(state.objects.length, 0);
});

test('failed Avito image generation keeps all existing photos and does not save partial changes', async () => {
  const items = [
    { externalId: '1', photos: 'https://x/layouts/branded-old.jpg\nhttps://x/house.jpg' },
    { externalId: '2', photos: 'https://x/layouts/branded-other.jpg' }
  ];
  const original = JSON.stringify(items);
  let saved = false, message = '';
  const button = { disabled: false, classList: { add() {}, remove() {} } };
  const state = {
    objects: items, activeSourceId: 'avito', document: { querySelector: () => button },
    assertBrandTargetsReady: () => ({ targets: items }),
    createBrandedLayoutUrlMap: async () => ({ urlMap: new Map([['1', 'https://x/layouts/branded-new.jpg']]), skipped: [{ ids: ['2'], message: 'HTTP 502' }] }),
    brandStatus: value => { message = value; }, showToast() {},
    save() { saved = true; }, invalidateGeneratedLink() {}, renderAll() {},
    addChangeLog() {}, loadLayouts: async () => {}, persistActiveBrandProfile: async () => {}
  };
  vm.createContext(state);
  vm.runInContext(extract('    async function insertBrandedLayoutsAsFirstPhotos(', '    async function copyText('), state);
  assert.equal(await state.insertBrandedLayoutsAsFirstPhotos(), false);
  assert.equal(JSON.stringify(state.objects), original);
  assert.equal(saved, false);
  assert.match(message, /HTTP 502/);
});

test('publication identity is never taken from another feed in the same project', async () => {
  const state = {
    currentProject: { id: 'p' }, runtimeMode: 'internal', URL, appState: { feedUrl: 'https://x/avito.xml' }, location: { origin: 'https://x' },
    document: { querySelector: () => null },
    normalizeFeedUrl: value => String(value || ''),
    feedSlugFromUrl: value => /\/f\/([^/]+)\.php$/.exec(value)?.[1] || '',
    fetch: async () => ({ ok: true, json: async () => ({ feeds: [
      { projectId: 'p', sourceUrl: 'https://x/cian.xml', slug: 'cian', url: 'https://x/f/cian.php' },
      { projectId: 'p', sourceUrl: 'https://x/avito.xml', slug: 'avito', url: 'https://x/f/avito.php' }
    ] }) })
  };
  vm.createContext(state);
  vm.runInContext(extract('    async function restorePublishedFeedIdentity(', '    function publishedManualOverrides('), state);
  await state.restorePublishedFeedIdentity();
  assert.equal(state.appState.generatedLink, 'https://x/f/avito.php');
});

test('a mismatched existing link is detached before another source can overwrite it', async () => {
  const source = { id: 'new', url: 'https://x/new.xml', publishedUrl: 'https://x/f/old.php' };
  const state = {
    appState: { feedUrl: source.url, generatedFeedId: 'old', generatedLink: source.publishedUrl },
    getActiveSource: () => source, currentFeedProjectKey: () => 'new',
    normalizeFeedUrl: value => String(value || ''), renderGeneratedLink() {},
    save() { source.publishedUrl = state.appState.generatedLink; }, renderSourceWorkspace() {}, renderProjectSources() {},
    restoreBrandProfile: async () => {},
    fetch: async () => ({ ok: true, json: async () => ({ feeds: [{ slug: 'old', sourceUrl: 'https://x/old.xml', url: 'https://x/f/old.php' }] }) })
  };
  vm.createContext(state);
  vm.runInContext(extract('    async function verifyPublishedFeedOwnership()', '    async function generateFeedLink()'), state);
  await assert.rejects(state.verifyPublishedFeedOwnership(), /ссылка другого фида/);
  assert.equal(state.appState.generatedFeedId, '');
  assert.equal(state.appState.generatedLink, '');
  assert.equal(source.publishedUrl, '');
});

test('a mismatched feed cannot overwrite another feed background profile', async () => {
  let saved = false;
  const state = {
    appState: { generatedFeedId: 'old' },
    verifyPublishedFeedOwnership: async () => { throw new Error('ссылка другого фида'); },
    activeBrandProfileSlug: () => 'old', brandProfiles: {}, activeBrandProjectKey: 'new',
    fetch: async () => { saved = true; return { ok: true }; }
  };
  vm.createContext(state);
  vm.runInContext(extract('    async function saveRemoteBrandProfile(', '    async function persistActiveBrandProfile('), state);
  await assert.rejects(state.saveRemoteBrandProfile(true), /ссылка другого фида/);
  assert.equal(saved, false);
});

test('changing feeds during image processing never modifies the newly selected feed', async () => {
  const items = [{ externalId: '1', photos: 'https://x/house.jpg' }];
  const button = { classList: { add() {}, remove() {} } };
  let saved = false;
  const state = {
    objects: items, activeSourceId: 'avito', document: { querySelector: () => button },
    assertBrandTargetsReady: () => ({ targets: items }),
    createBrandedLayoutUrlMap: async () => {
      state.activeSourceId = 'cian';
      return { urlMap: new Map([['1', 'https://x/layouts/branded-new.jpg']]), skipped: [] };
    },
    brandStatus() {}, showToast() {}, save() { saved = true; }
  };
  vm.createContext(state);
  vm.runInContext(extract('    async function insertBrandedLayoutsAsFirstPhotos(', '    async function copyText('), state);
  assert.equal(await state.insertBrandedLayoutsAsFirstPhotos(), false);
  assert.equal(items[0].photos, 'https://x/house.jpg');
  assert.equal(saved, false);
});

test('successful rendering puts the generated layouts first and persists the clean state', async () => {
  const items = [{ externalId: '1', photos: 'https://x/house.jpg' }, { externalId: '2', photos: 'https://x/house2.jpg' }];
  const button = { classList: { add() {}, remove() {} } };
  let saved = false, profileSaved = false;
  const state = {
    objects: items, activeSourceId: 'avito', brandLayoutsDirty: true, document: { querySelector: () => button },
    assertBrandTargetsReady: () => ({ targets: items }),
    createBrandedLayoutUrlMap: async () => ({ urlMap: new Map(items.map(item => [item.externalId, `https://x/layouts/branded-${item.externalId}.jpg`])), skipped: [] }),
    prependPhotoUrl: (item, url) => `${url}\n${item.photos}`,
    invalidateGeneratedLink() {}, save() { saved = true; }, addChangeLog() {},
    loadLayouts: async () => {}, renderAll() {}, showToast() {}, brandStatus() {}, skippedBrandMessage: () => '',
    persistActiveBrandProfile: async () => { profileSaved = !state.brandLayoutsDirty; }
  };
  vm.createContext(state);
  vm.runInContext(extract('    async function insertBrandedLayoutsAsFirstPhotos(', '    async function copyText('), state);
  assert.equal(await state.insertBrandedLayoutsAsFirstPhotos(), true);
  assert.match(state.objects[0].photos, /^https:\/\/x\/layouts\/branded-1\.jpg\n/);
  assert.match(state.objects[1].photos, /^https:\/\/x\/layouts\/branded-2\.jpg\n/);
  assert.equal(saved, true);
  assert.equal(profileSaved, true);
});

test('refresh preserves branding only when the apartment layout has not changed', () => {
  const state = {
    sourceLayoutPhoto: item => item.layoutPhoto,
    photoList: item => String(item.photos || '').split('\n').filter(Boolean),
    isBrandedLayoutUrl: url => url.includes('/layouts/branded-'),
    prependPhotoUrl: (item, url) => `${url}\n${item.photos}`
  };
  vm.createContext(state);
  vm.runInContext(extract('    function keepExistingBrandedLayout(', '    function applySourceOverrides('), state);
  const previous = { layoutPhoto: 'https://x/uploads/preset/1.png', photos: 'https://x/layouts/branded-1.jpg\nhttps://x/house.jpg' };
  const unchanged = { layoutPhoto: previous.layoutPhoto, photos: 'https://x/house-new.jpg' };
  const changed = { layoutPhoto: 'https://x/uploads/preset/2.png', photos: 'https://x/house-new.jpg' };
  assert.equal(state.keepExistingBrandedLayout(unchanged, previous).photos, 'https://x/layouts/branded-1.jpg\nhttps://x/house-new.jpg');
  assert.equal(state.keepExistingBrandedLayout(changed, previous).photos, changed.photos);
  assert.equal(state.keepExistingBrandedLayout(unchanged, null).photos, unchanged.photos);
});

test('section editor saves separate IDs and validation uses the exported values', async () => {
  const { JSDOM } = require('jsdom');
  const codec = require('./feed-codec');
  new Function(html.match(/<script>([\s\S]*?)<\/script>/)[1]);
  for (const activePlatform of ['cian', 'yandex']) {
    const { document, DOMParser } = new JSDOM('<div id="complexSummary"></div><div id="complexList"></div>').window;
    const source = {};
    const objects = ['3.1','3.2','3.3'].map(sectionNumber => ({ externalId: sectionNumber, complexName: 'Кедровый берег', sectionNumber }));
    const state = { document, DOMParser, activePlatform, objects, getActiveSource: () => source,
      SectionIdRules: require('./section-id-rules'), normalizeProjectName: String, publishedComplexes: new Set(),
      requiredIssues: () => [], save() {}, flushProjectStateSync: async () => true, showToast() {}, feedImageList: () => [],
      buildCianXml: codec.buildCianXml, buildYandexXml: codec.buildYandexXml };
    vm.runInNewContext([
      extract('    function escapeXml(', '    function cdata('),
      extract('    function flatCount(', '    function saveProjectSources()'),
      extract('    function resolveSectionIds(', '    function photoList('),
      extract('    function validateFeedForPlatform(', '    function renderFeedValidator('),
      extract('    document.querySelector("#complexList").addEventListener', '    document.querySelectorAll("[data-editor-anchor]").forEach')
    ].join('\n'), state);
    state.renderComplexes();
    const row = document.querySelector('[data-section="3.2"]');
    row.querySelector('[data-section-house-id]').value = '123';
    row.querySelector('button').click();
    await new Promise(resolve => setImmediate(resolve));
    assert.ok(row.querySelector('[data-go=results]'));
    assert.deepEqual(codec.parseXmlFile(state.buildXml()).objects.map(x => x.houseId), ['', '123', '']);
    const issue = state.validateFeedForPlatform().find(x => /House\/Id|yandex-house-id/.test(x.title));
    assert.deepEqual([...issue.ids], ['3.1','3.3']);
    row.querySelector('[data-section-house-id]').value = '';
    row.querySelector('button').click();
    await new Promise(resolve => setImmediate(resolve));
    assert.ok(row.querySelector('[data-go=results]'));
    assert.equal(codec.parseXmlFile(state.buildXml()).objects[1].houseId, '');
  }
});
