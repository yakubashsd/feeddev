'use strict';
const {test}=require('node:test');
const assert=require('node:assert/strict');
const {syncInterval,isSyncDue}=require('./source-schedule');

test('validates every supported schedule and rejects unexpected values',()=>{
 for(const value of ['manual','60','180','360','720','1440']) assert.equal(syncInterval(value),value);
 assert.equal(syncInterval(undefined),'720');
 assert.throws(()=>syncInterval('5'),/Недопустимая/);
});
test('manual mode does not run; each automatic interval uses the last attempt',()=>{
 const now=Date.parse('2026-12-07T10:00:00Z');
 assert.equal(isSyncDue({syncInterval:'manual'},now),false);
 for(const minutes of [60,180,360,720,1440]){
  const interval=String(minutes), ms=minutes*60000;
  assert.equal(isSyncDue({syncInterval:interval,sourceSyncAt:new Date(now-ms+1).toISOString()},now),false,interval);
  assert.equal(isSyncDue({syncInterval:interval,sourceSyncAt:new Date(now-ms).toISOString()},now),true,interval);
 }
 assert.equal(isSyncDue({sourceSyncAt:new Date(now-11*3600000).toISOString()},now),false,'legacy interval remains 12 hours');
 assert.equal(isSyncDue({sourceSyncAt:new Date(now-12*3600000).toISOString()},now),true);
});
