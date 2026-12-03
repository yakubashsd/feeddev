'use strict';
const {test}=require('node:test');
const assert=require('node:assert/strict');
const {XMLParser,XMLValidator}=require('fast-xml-parser');
const {normalizeCianFeed}=require('./cian-layout');
const codec=require('./feed-codec');
const {synchronize}=require('./feed-platform-sync');
const parse=xml=>new XMLParser({ignoreAttributes:false}).parse(xml).feed.object;
const old='<feed><object><ExternalId>1</ExternalId><LayoutPhoto><FullUrl>https://x/uploads/preset/original.png</FullUrl><IsDefault>0</IsDefault></LayoutPhoto><Photos><PhotoSchema><FullUrl>https://x/layouts/planirovka-na-podlozhke-1.jpg</FullUrl><IsDefault>0</IsDefault></PhotoSchema><PhotoSchema><FullUrl>https://x/house.jpg</FullUrl><IsDefault>1</IsDefault></PhotoSchema></Photos></object></feed>';
test('legacy Cian feed promotes underlay to LayoutPhoto and keeps original',()=>{
 const result=normalizeCianFeed(old), obj=parse(result);assert.equal(XMLValidator.validate(result),true);
 assert.match(obj.LayoutPhoto.FullUrl,/planirovka-na-podlozhke/);assert.equal(obj.LayoutPhoto.IsDefault,1);
 assert.equal(obj.Photos.PhotoSchema.length,2);assert.match(obj.Photos.PhotoSchema[0].FullUrl,/original.png/);
 assert.ok(obj.Photos.PhotoSchema.every(p=>p.IsDefault===0));assert.equal(normalizeCianFeed(result),result);
});
test('adds absent or self-closing flags and preserves feeds without branded images',()=>{
 const input=old.replace('<IsDefault>0</IsDefault></LayoutPhoto>','</LayoutPhoto>').replace('<IsDefault>1</IsDefault></PhotoSchema>','<IsDefault/></PhotoSchema>');
 const obj=parse(normalizeCianFeed(input));assert.equal(obj.LayoutPhoto.IsDefault,1);assert.ok(obj.Photos.PhotoSchema.every(p=>p.IsDefault===0));
 const plain=old.replace('planirovka-na-podlozhke-1.jpg','ordinary.jpg');assert.equal(normalizeCianFeed(plain),plain);
});
test('new Cian exports put branded image in LayoutPhoto and recover original when importing',()=>{
 const item={externalId:'1',layoutPhoto:'https://x/uploads/preset/original.png',photos:'https://x/layouts/branded-1.jpg\nhttps://x/house.jpg'};
 const xml=codec.buildCianXml([item]),obj=parse(xml);assert.match(obj.LayoutPhoto.FullUrl,/branded-/);assert.equal(obj.LayoutPhoto.IsDefault,1);
 assert.equal(codec.parseXmlFile(xml).objects[0].layoutPhoto,item.layoutPhoto);
});
test('sync retains branded LayoutPhoto without regenerating it',async()=>{
 const current=normalizeCianFeed(old), source=old.replace('https://x/layouts/planirovka-na-podlozhke-1.jpg','https://x/ordinary.jpg');let calls=0;
 const result=await synchronize({sourceXml:source,currentXml:current,platform:'cian',brandNew:async()=>{calls++;return 'https://x/layouts/branded-new.jpg'}});
 assert.equal(calls,0);assert.match(parse(result.xml).LayoutPhoto.FullUrl,/planirovka-na-podlozhke/);
});
