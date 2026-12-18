const test = require('node:test');
const assert = require('node:assert/strict');
const vm = require('node:vm');
const { JSDOM } = require('jsdom');
const html = require('node:fs').readFileSync(__dirname + '/feed-generator.html', 'utf8');
function section(start, end) {
  const offset = html.indexOf(start);
  const limit = html.indexOf(end, offset);
  assert.ok(offset >= 0 && limit > offset);
  return html.slice(offset,limit);
}

test('catalog flags missing branding only if a template is configured and preserves sync failures', () => {
  const catalogChecks = new Map([['url',{level:'ok', count:3, branded:0}]]);
  const context = vm.createContext({catalogChecks});
  vm.runInContext(section('function catalogState(', 'window.setInterval'),context);
  const source = {publishedUrl:'url',interval:'manual'};
  assert.equal(context.catalogState(source).level,'ok');
  assert.equal(context.catalogState({...source, branding:true}).level,'warn');
  assert.equal(context.catalogState({...source, syncFailed:true}).level,'bad');
  assert.equal(context.catalogState({...source, interval:'60',syncAt:'2020-01-01'}).label,'Обновление задерживается');
});

test('same-origin XML checks sample local images and report missing files', async () => {
  const {DOMParser} = new JSDOM().window;
  const xml = '<Ads>' + [1,2,3,4].map(i => '<Ad><Id>'+i+'</Id><Images><Image url="/layouts/branded-'+i+'.jpg"/></Images></Ad>').join('') + '</Ads>';
  let checked = 0;
  const context = vm.createContext({
    DOMParser, location:new URL('https://feed.test/'), URL, AbortController, setTimeout,clearTimeout,
    fetch:async (url,options) => {
      if(options.method !== 'HEAD') return {ok:true,text:async()=>xml};
      checked++;
      return {ok:!url.endsWith('2.jpg'),headers:new Headers({'content-type':'image/jpeg'})};
    }
  });
  vm.runInContext(section('function isBrandedLayoutUrl(', 'function unbrandedPhotoUrls(') + section('async function inspectPublicFeed(', 'async function checkCatalog('),context);
  const result = await context.inspectPublicFeed('https://feed.test/f/test.php');
  assert.equal(checked,3);
  assert.equal(result.branded,4);
  assert.equal(result.level,'warn');
  assert.equal((await context.inspectPublicFeed('https://other.test/f/test.php')).level,'warn');
});

test('retry only uploads failed groups and invalidates cache after template or feed changes', async () => {
  let fail = true;
  const calls = [];
  const targets = ['1','2'].map(externalId => ({externalId}));
  const context = vm.createContext({
    document:new JSDOM('<div id="layoutFailures"></div><button id="retryLayouts"></button>').window.document,
    activeSourceId:'a',activePlatform:'avito',brandBadgeDataUrl:'image',retryBatch:null,
    loadImageForCanvas:async()=>({}),brandConfig:()=>({}),persistActiveBrandProfile:async()=>{},
    sourceLayoutPhoto:item=>item.externalId,templateText:()=>'',brandStatus(){},proxyImageUrl:x=>x,
    drawBrandedLayout(){},brandedLayoutBlob:async()=>({blob:{size:42}}),pluralRu:()=>'',
    uploadBrandedLayout:async({item})=>{
      calls.push(item.externalId);
      if(fail && item.externalId==='2')throw Error('offline');
      return {url:'branded-'+item.externalId};
    }
  });
  vm.runInContext(section('async function createBrandedLayoutUrlMap(', 'function assertBrandTargetsReady('),context);
  const run = () => context.createBrandedLayoutUrlMap({},targets);
  assert.equal((await run()).skipped.length,1);
  fail=false;
  assert.equal((await run()).urlMap.size,2);
  assert.deepEqual(calls,['1','2','2']);
  fail=true;
  await run();
  context.brandBadgeDataUrl='other';
  await run();
  context.activeSourceId='b';
  await run();
  assert.deepEqual(calls.slice(3),['1','2','1','2','1','2']);
});
