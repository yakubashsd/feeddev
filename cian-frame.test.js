'use strict';
const {test}=require('node:test');
const assert=require('node:assert/strict');
const sharp=require('sharp');
const {createCianSafeImage}=require('./cian-frame');
test('Cian branded image fits inside a white square with safe edges',async()=>{
 const input=await sharp({create:{width:1600,height:800,channels:3,background:'#c02020'}}).png().toBuffer();
 const result=await createCianSafeImage(input);
 const {data,info}=await sharp(result).removeAlpha().raw().toBuffer({resolveWithObject:true});
 assert.equal(info.width,1024);assert.equal(info.height,1024);
 const pixel=(x,y)=>[...data.subarray((y*info.width+x)*3,(y*info.width+x)*3+3)];
 const corner=pixel(0,0), edge=pixel(10,512),center=pixel(512,512);
 assert.ok(corner.every(c=>c>245));assert.ok(edge.every(c=>c>245));assert.ok(center[0]>150 && center[1]<80);
});
