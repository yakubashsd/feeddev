const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const sharp = require('sharp');
const codec = require('./feed-codec');

test('isolated server: login, project, layout upload, Avito publication and update schedule', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'feeddev-workflow-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  for (const entry of fs.readdirSync(__dirname)) {
    if (/\.(js|json|html|css)$/.test(entry) && !entry.endsWith('.test.js')) fs.copyFileSync(path.join(__dirname, entry), path.join(dir, entry));
  }
  fs.symlinkSync(path.join(__dirname, 'node_modules'), path.join(dir, 'node_modules'), 'dir');
  const old = { ...process.env };
  process.env.AUTH_USERNAME = 'integration-user';
  process.env.AUTH_PASSWORD = 'integration-password';
  process.env.AUTH_SECRET = 'integration-secret';
  process.env.APP_MODE = 'internal';
  delete process.env.BLOB_READ_WRITE_TOKEN;
  delete process.env.VERCEL;
  delete process.env.PUBLIC_BASE_URL;
  const handle = require(path.join(dir, 'server.js'));
  const server = http.createServer(handle);
  await new Promise((resolve, reject) => server.once('error', reject).listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => server.close(resolve)));
  t.after(() => { for (const key of ['AUTH_USERNAME', 'AUTH_PASSWORD', 'AUTH_SECRET', 'APP_MODE', 'BLOB_READ_WRITE_TOKEN', 'VERCEL', 'PUBLIC_BASE_URL']) { if (old[key] === undefined) delete process.env[key]; else process.env[key] = old[key]; } });
  const base = `http://127.0.0.1:${server.address().port}`;
  const login = await fetch(`${base}/api/auth-login`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ username: 'integration-user', password: 'integration-password' }) });
  assert.equal(login.status, 200);
  const cookie = login.headers.get('set-cookie').split(';')[0];
  async function api(url, method, data) {
    const response = await fetch(base + url, { method, headers: { cookie, 'content-type': 'application/json' }, ...(data === undefined ? {} : { body: JSON.stringify(data) }) });
    const result = await response.json();
    assert.ok(response.ok, `${method} ${url}: ${JSON.stringify(result)}`);
    return result;
  }
  const project = await api('/api/projects', 'POST', { name: 'Тестовый проект' });
  assert.ok(project.id);
  const image = await sharp({ create: { width: 40, height: 40, channels: 3, background: '#1255aa' } }).jpeg().toBuffer();
  const layout = await api('/api/layouts', 'POST', { name: 'Планировка на подложке 1', fileName: 'branded-1.jpg', contentType: 'image/jpeg', fileBase64: image.toString('base64') });
  assert.equal((await fetch(layout.url)).status, 200);
  const layoutHead = await fetch(layout.url, { method: 'HEAD' });
  assert.equal(layoutHead.status, 200);
  assert.match(layoutHead.headers.get('content-type'), /^image\/jpeg/);
  assert.equal((await layoutHead.arrayBuffer()).byteLength, 0);
  const item = { externalId: '1', layoutPhoto: 'https://example.test/uploads/preset/1.png', photos: `${layout.url}\nhttps://example.test/house.jpg`, price: '100000', totalArea: '40', rooms: '1', address: 'Тюмень', phone: '79990000000', floor: '1', floorsCount: '10' };
  const record = await api('/api/feeds', 'POST', { projectId: project.id, platform: 'avito', sourceType: 'file', syncInterval: 'manual', slug: 'integration-avito', xml: codec.buildAvitoXml([item]) });
  const publicResponse = await fetch(record.url);
  assert.equal(publicResponse.status, 200);
  const parsed = codec.parseXmlFile(await publicResponse.text());
  assert.equal(parsed.objects[0].photos.split('\n')[0], layout.url);
  const rules = [{ complex: 'Кедровый берег', section: 'ГП 3.2', complexId: '222', houseId: '333' }];
  const cian = await api('/api/feeds', 'POST', { projectId: project.id, platform: 'cian', sourceType: 'file', syncInterval: 'manual', slug: 'integration-cian', xml: codec.buildCianXml([item]), sectionIdRules: rules });
  assert.deepEqual(cian.sectionIdRules, rules);
  const feeds = await api('/api/feeds', 'GET');
  assert.deepEqual(feeds.feeds.find(feed => feed.slug === cian.slug).sectionIdRules, rules);
  const publish = items => api('/api/feeds?slug=' + cian.slug, 'PUT', {
    platform: 'cian', sourceType: 'file', projectId: project.id, xml: codec.buildCianXml(items)
  });
  const visibility = (key, hidden, ids) => api('/api/feeds/' + cian.slug + '/visibility', 'PUT', { key, hidden, ids });
  const visible = async () => {
    const xml = await (await fetch(cian.url)).text();
    return require('./feed-platform-sync').blocks(xml, 'cian').map(entry => entry.id);
  };
  const one = { ...item, complexName: 'Берег' };
  const two = { ...item, externalId: '2', complexName: 'Парк' };
  await publish([one, two]);
  await visibility('берег', true, ['1']);
  assert.deepEqual(await visible(), ['2']);
  await publish([one, two, { ...one, externalId: '3' }]);
  assert.deepEqual(await visible(), ['2']);
  await visibility('парк', true, ['2']);
  assert.deepEqual(await visible(), []);
  assert.equal(codec.parseXmlFile(await (await fetch(record.url)).text()).objects.length, 1);
  await visibility('берег', false, []);
  assert.deepEqual(await visible(), ['1', '3']);
  await visibility('парк', false, []);
  assert.deepEqual(await visible(), ['1', '2', '3']);
  const scriptResponse = await fetch(`${base}/section-id-rules.js`, { headers: { cookie } });
  assert.equal(scriptResponse.status, 200);
  const schedule = await api(`/api/feeds/${record.slug}/schedule`, 'PUT', { interval: '720' });
  assert.equal(schedule.interval, '720');
});
