const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const sharp = require('sharp');

test('Avito server generation produces a JPEG with the apartment plan over the background', async () => {
  const plan = await sharp({ create: { width: 40, height: 40, channels: 3, background: '#000000' } }).png().toBuffer();
  const background = await sharp({ create: { width: 200, height: 100, channels: 3, background: '#0066cc' } }).png().toBuffer();
  const source = fs.readFileSync(require('node:path').join(__dirname, 'server.js'), 'utf8');
  const code = source.slice(source.indexOf('function clampNumber('), source.indexOf('async function syncPublishedFeeds('));
  let saved;
  const state = {
    sharp, Buffer, URL, MAX_LAYOUT_BYTES: 12 * 1024 * 1024,
    PUBLIC_BASE_URL: 'https://example.test',
    feedMonitor: { download: async () => plan },
    makeSlug: value => String(value).toLowerCase().replace(/[^a-z0-9-]/g, '-'),
    persistLayoutFile: async (name, data) => { saved = data; return null; },
    persistLayoutRecord: async () => {},
    createCianSafeImage: async data => data
  };
  vm.createContext(state);
  vm.runInContext(code, state);
  const url = await state.createServerBrandedLayout({
    sourceUrl: 'https://example.test/plan.png',
    profile: { assetDataUrl: `data:image/png;base64,${background.toString('base64')}`, safeXPercent: 50, safeYPercent: 0, safeWidthPercent: 50, safeHeightPercent: 100, widthPercent: 50 },
    record: { platform: 'avito', slug: 'avito', url: 'https://example.test/f/avito.php' },
    externalId: '1'
  });
  assert.match(url, /\/layouts\/branded-auto-avito-1\.jpg$/);
  const image = sharp(saved);
  const metadata = await image.metadata();
  assert.equal(metadata.format, 'jpeg');
  assert.equal(metadata.width, 200);
  assert.equal(metadata.height, 100);
  const raw = await image.removeAlpha().raw().toBuffer({ resolveWithObject: true });
  const pixel = (x, y) => [...raw.data.subarray((y * raw.info.width + x) * 3, (y * raw.info.width + x) * 3 + 3)];
  const left = pixel(20, 50), right = pixel(150, 50);
  assert.ok(left[2] > 150 && left[0] < 40, `background: ${left}`);
  assert.ok(right.every(value => value < 30), `plan: ${right}`);
});
