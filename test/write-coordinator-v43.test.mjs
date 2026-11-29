import test from 'node:test';
import assert from 'node:assert/strict';
import { Tier2WriteCoordinator, Tier2WriteCoordinatorError } from '../src/write-coordinator.mjs';

test('enqueue from flushBatch is rejected before it can mutate the in-flight watermark', () => {
  let coordinator, enqueueError;
  const committed=[];
  coordinator=new Tier2WriteCoordinator({intervalMs:60000,flushBatch(entries){
    try{coordinator.enqueue({id:'reentrant'});}catch(error){enqueueError=error;}
    committed.push(...entries);
  }});
  try{
    coordinator.enqueue({id:'accepted'});
    const result=coordinator.flushSync('outer barrier');
    assert.equal(result.committedSeq,1);
    assert.equal(coordinator.pendingCount,0);
    assert.deepEqual(committed.map(row=>row.id),['accepted']);
    assert.ok(enqueueError instanceof Tier2WriteCoordinatorError);
    assert.equal(enqueueError.code,'REENTRANT_ENQUEUE');
  }finally{coordinator.closeSync();}
});

test('enqueue from failure observer is rejected and cannot extend the retained failed batch', () => {
  let coordinator, enqueueError, fail=true;
  coordinator=new Tier2WriteCoordinator({intervalMs:60000,flushBatch(){if(fail)throw new Error('disk failure');},onFailure(){try{coordinator.enqueue({id:'observer'});}catch(error){enqueueError=error;}}});
  try{
    coordinator.enqueue({id:'accepted'});
    assert.throws(()=>coordinator.flushSync('fault'),/disk failure/);
    assert.equal(coordinator.pendingCount,1);
    assert.equal(coordinator.committedSeq,0);
    assert.equal(enqueueError.code,'REENTRANT_ENQUEUE');
  }finally{fail=false;coordinator.closeSync();}
});
