const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');

const html = fs.readFileSync(require('node:path').join(__dirname, 'feed-generator.html'), 'utf8');
function extract(from, to) { return html.slice(html.indexOf(from), html.indexOf(to)); }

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
