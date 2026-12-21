'use strict';
const {test}=require('node:test');
const assert=require('node:assert/strict');
const codec=require('./feed-codec');
const {synchronize,blocks}=require('./feed-platform-sync');
const builders={cian:codec.buildCianXml,avito:codec.buildAvitoXml,yandex:codec.buildYandexXml,domclick:codec.buildDomclickXml};
function flat(id,price){return {externalId:String(id),price:String(price),layoutPhoto:`https://example.test/uploads/preset/${id}.png`,photos:`https://example.test/house/${id}.jpg`,description:'Квартира',address:'Тюмень',totalArea:'50',rooms:'2',phone:'1234567890',floor:'3',floorsCount:'10',complexName:'Дом',year:'2028'};}
for(const [sourceFormat,sourceBuild] of Object.entries(builders)) for(const [target,targetBuild] of Object.entries(builders)) test(`${sourceFormat} to ${target} keeps branded image first and creates new branded image`,async()=>{
 const source=sourceBuild([flat(1,200),flat(2,300)]);
 const currentFlat=flat(1,100); currentFlat.photos=`https://example.test/layouts/branded-old.jpg\n${currentFlat.photos}`;
 const current=targetBuild([currentFlat]);
 const result=await synchronize({sourceXml:source,currentXml:current,platform:target,brandNew:async item=>`https://example.test/layouts/branded-${item.externalId}.jpg`});
 const objects=blocks(result.xml,target);assert.equal(objects.length,2);assert.equal(result.sourceObjects,2);
 assert.match(objects[0].block,/branded-old\.jpg/);assert.match(objects[1].block,/branded-2\.jpg/);
 assert.match(objects[0].block,/>200</);assert.ok(objects[1].block.indexOf('branded-2.jpg') < objects[1].block.indexOf('house/2.jpg'));
});
test('failed generation retains published version by rejecting synchronization',async()=>{
 const source=builders.cian([flat(1,200),flat(2,300)]), current=builders.avito([flat(1,100)]);
 await assert.rejects(synchronize({sourceXml:source,currentXml:current,platform:'avito',brandNew:async()=>{throw Error('ошибка изображения')}}),/ошибка изображения/);
});
test('manual price remains after sync',async()=>{
 const source=builders.cian([flat(1,200)]), current=builders.yandex([flat(1,100)]);
 const result=await synchronize({sourceXml:source,currentXml:current,platform:'yandex',manualOverrides:{1:{price:'150'}}});
 assert.match(result.xml,/>150</);
});
test('Avito regenerates branding when the original apartment layout changes',async()=>{
 const original=flat(1,100); original.photos=`https://example.test/layouts/branded-old.jpg\n${original.photos}`;
 const changed=flat(1,200); changed.layoutPhoto='https://example.test/uploads/preset/new.png';
 const result=await synchronize({sourceXml:builders.avito([changed]),currentXml:builders.avito([original]),platform:'avito',brandNew:async item=>{
  assert.equal(item.layoutPhoto,changed.layoutPhoto);
  return 'https://example.test/layouts/branded-new.jpg';
 }});
 const item=codec.parseXmlFile(result.xml).objects[0];
 assert.equal(item.photos.split('\n')[0],'https://example.test/layouts/branded-new.jpg');
 assert.ok(item.photos.includes(changed.layoutPhoto));
 assert.ok(!item.photos.includes('branded-old.jpg'));
 assert.ok(!item.photos.includes('uploads/preset/1.png'));
});
test('existing objects without branding are repaired, and branded images move to first position',async()=>{
 for(const [platform,build] of Object.entries(builders)) {
  const source=builders.cian([flat(1,200),flat(2,300)]);
  const current=build([flat(1,100),flat(2,300)]);
  const result=await synchronize({sourceXml:source,currentXml:current,platform,brandNew:async item=>`https://example.test/layouts/branded-${item.externalId}.jpg`});
  for(const entry of blocks(result.xml,platform)) assert.ok(entry.block.indexOf('branded-') < entry.block.indexOf('house/'));
 }
});
test('malformed, empty, duplicate or wrong target XML is rejected',async()=>{
 const good=builders.avito([flat(1,1)]);
 for(const source of ['<feed>', '<feed></feed>', builders.cian([flat(1,1),flat(1,2)])]) await assert.rejects(synchronize({sourceXml:source,currentXml:good,platform:'avito'}));
 await assert.rejects(synchronize({sourceXml:builders.cian([flat(1,1)]),currentXml:good,platform:'cian'}));
});

test('section IDs apply on refresh to existing and new Cian and Yandex objects without crossing complexes', async () => {
 for (const platform of ['cian', 'yandex']) {
  const base = { ...flat(1, 1), complexName: 'Кедровый берег', sectionNumber: 'ГП 3.1', complexId: '4097126', houseId: '10936662' };
  const second = { ...base, externalId: '2', sectionNumber: 'ГП 3.2' };
  const other = { ...second, externalId: '3', complexName: 'Другой ЖК' };
  const rules = [{ complex: 'Кедровый берег', section: 'ГП 3.2', complexId: '222', houseId: '333' }];
  const currentXml = builders[platform]([base, second]);
  const sourceXml = builders[platform]([base, second, other, { ...second, externalId: '4' }]);
  const result = await synchronize({ sourceXml, currentXml, platform, sectionIdRules: rules });
  const parsed = require('./feed-codec').parseXmlFile(result.xml).objects;
  assert.deepEqual(parsed.map(x => [x.complexId, x.houseId]), [['4097126', '10936662'], ['222', '333'], ['4097126', '10936662'], ['222', '333']]);
 }
});

test('moving an apartment between sections replaces stale IDs and retains its branded plan', async () => {
  for (const platform of ['cian', 'yandex']) {
    const build = builders[platform];
    const original = { ...flat(1, 100), sectionNumber: 'ГП 3.2', complexId: '10', houseId: '20' };
    const published = { ...original, complexId: '111', houseId: '222', photos: 'https://example.test/layouts/branded-old.jpg' };
    const sourceXml = build([{ ...original, sectionNumber: 'ГП 3.3', price: '200' }]);
    const old = { complex: 'Дом', section: 'ГП 3.2', complexId: '111', houseId: '222' };
    for (const next of [null, { complex: 'Дом', section: 'ГП 3.3', houseId: '333' }]) {
      const result = await synchronize({ platform, sourceXml, currentXml: build([published]), sectionIdRules: [old, next].filter(Boolean) });
      const [item] = codec.parseXmlFile(result.xml).objects;
      assert.deepEqual([item.sectionNumber, item.complexId, item.houseId, item.price], ['ГП 3.3', '10', next?.houseId || '20', '200']);
      assert.match(result.xml, /branded-old.jpg/);
    }
  }
});

test('CIAN GP-1.2 refreshes stale house ID with apartment and section overrides taking priority', async () => {
  const item = {...flat(68,100),complexId:'5447285',houseId:'10939460',sectionNumber:'ГП-1.2'};
  const input = {platform:'cian', sourceXml:builders.cian([item]),currentXml:builders.cian([{...item,houseId:'10461514'}])};
  const manualOverrides = {68:{houseId:'123'}};
  const sectionIdRules = [{complex:item.complexName,section:item.sectionNumber,houseId:'456'}];
  for (const [options, expected] of [[{},item.houseId],[{manualOverrides},'123'],[{manualOverrides,sectionIdRules},'456']]) {
    const {xml} = await synchronize({...input,...options});
    const result = codec.parseXmlFile(xml).objects[0];
    assert.deepEqual([result.complexId,result.houseId],[item.complexId,expected]);
  }
});
