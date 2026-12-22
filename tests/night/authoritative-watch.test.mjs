import test from 'node:test';
import assert from 'node:assert/strict';
import {createService} from '../../services/together/server.mjs';
import {watchIntent, roomTarget, acknowledgePlayerControl, pendingPlayerControl} from '../../src/night/WatchModel.mjs';
import {timelinePosition} from '../../services/together/timeline.mjs';

test('seeking survives a subsequent play/rate event without turning the jump into an old position report',()=>{
 const sample={position:90,paused:false,rate:1},extra={baseControlRevision:2,sourceRevision:1,commandId:'a'.repeat(32),seekSerial:4};
 const seek=watchIntent(null,sample,{...extra,event:'seeked'});
 const next=watchIntent(seek,{...sample,position:90.1},{...extra,event:'play',commandId:'b'.repeat(32)});
 assert.equal(next.seek,true);assert.equal(next.seekSerial,4);assert.equal(next.commandId,seek.commandId);assert.equal(next.baseControlRevision,2);
});

test('the server clock progresses without trusting the owner playback sample and clamps to content duration',()=>{
 const room={position:10,paused:false,rate:1,updatedAt:1000,duration:100};
 assert.equal(timelinePosition(room,91000),100);assert.equal(timelinePosition({...room,paused:true},91000),10);
 assert.equal(roomTarget({...room,controlRevision:4,sourceRevision:2},2000).controlRevision,4);
});

test('a shared skip is committed once, old samples cannot roll it back, and stale commands cannot replay after a source change',async()=>{
 let time=1000;const server=await createService({now:()=>time});await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));const endpoint=`http://127.0.0.1:${server.address().port}`;
 const call=async(path,user,body)=>{const response=await fetch(endpoint+path,{method:body?'POST':'GET',headers:user?{Authorization:`Bearer ${user.id}:${user.token}`}:{},body:body?JSON.stringify(body):undefined});return {status:response.status,...await response.json()};};
 const act=(user,body)=>call('/v1/action',user,body);
 try{
  const a=await call('/v1/register',null,{}),b=await call('/v1/register',null,{});
  const room=(await act(a,{type:'room-create',url:'https://example.test/episode',authority:'server'})).room;
  await act(a,{type:'friend-request',id:b.id});await act(b,{type:'friend-accept',id:a.id});await act(a,{type:'room-invite',room:room.id,id:b.id});await act(b,{type:'room-join',room:room.id});
  const control=(id,base,position,command='seek',sourceRevision=0)=>({type:'room-control',room:room.id,commandId:id.repeat(32),sourceRevision,baseControlRevision:base,position,paused:false,rate:1,command});
  assert.equal((await act(a,control('a',0,0,'play'))).status,200);time=3000;
  const report=await act(a,{type:'room-state',room:room.id,revision:1,position:0,paused:true,rate:1});assert.equal(report.room.position,2);assert.equal(report.room.paused,false);
  const skip=control('b',1,90);const skipped=await act(b,skip);assert.equal(skipped.room.position,90);const rev=skipped.room.revision;
  time=5000;const stale=await act(a,{type:'room-state',room:room.id,revision:rev,position:2,paused:false,rate:1});assert.equal(stale.room.position,92);
  const duplicate=await act(b,skip);assert.equal(duplicate.room.position,92);assert.equal(duplicate.room.revision,rev);
  assert.equal((await act(a,control('c',1,2))).status,409);
  const changed=await act(a,{type:'room-source',room:room.id,url:'https://example.test/episode-2'});assert.equal(changed.room.sourceRevision,1);assert.equal(changed.room.duration,null);
  assert.equal((await act(b,control('d',changed.room.controlRevision,90,'seek',0))).status,409);
  const ad=await act(b,{type:'room-ready',room:room.id,ready:true,ad:true,blocker:'none'});assert.ok(ad.room.readiness.hold);
  assert.equal((await act(a,control('e',ad.room.controlRevision,90,'seek',1))).status,409);
  time+=3000;const ready=await act(b,{type:'room-ready',room:room.id,ready:true,ad:false,blocker:'none'});assert.equal(ready.room.position,0);assert.equal(ready.room.readiness.hold,null);
 }finally{await new Promise(resolve=>server.close(resolve));}
});


test('starting a room from a playing video preserves its position; casting does not reset the server clock',async()=>{
 let time=1000;const server=await createService({now:()=>time});await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));const base=`http://127.0.0.1:${server.address().port}`;
 const call=async(path,user,body)=>{const response=await fetch(base+path,{method:'POST',headers:user?{Authorization:`Bearer ${user.id}:${user.token}`}:{},body:JSON.stringify(body)});assert.equal(response.status,200);return response.json();};
 try{const user=await call('/v1/register',null,{});const state=await call('/v1/action',user,{type:'room-create',url:'https://example.test/watch',authority:'server',position:42,paused:false,rate:1,duration:1500});assert.equal(state.room.position,42);time+=5000;const cast=await call('/v1/action',user,{type:'room-cast',room:state.room.id,active:true});assert.equal(cast.room.position,47);assert.equal(cast.room.paused,false);}finally{await new Promise(resolve=>server.close(resolve));}
});

test('a delayed local seek can follow confirmed play and seek events from the same player only', () => {
  const snapshot = (revision, id) => ({
    authority: 'server', sourceRevision: 0, controlRevision: revision, lastCommand: {id},
  });
  const control = (sequence, base, event) => watchIntent(null, {position: 3, paused: false, rate: 1}, {
    sequence, event, commandId: String(sequence), baseControlRevision: base, sourceRevision: 0, seekSerial: sequence,
  });
  const play = acknowledgePlayerControl(null, control(1, 4, 'play'), snapshot(5, '1'));
  const room = snapshot(6, '2');
  const ack = acknowledgePlayerControl(play, control(2, 5, 'seeked'), room);
  const skip = {...control(3, 4, 'seeked'), position: 18};
  assert.deepEqual(pendingPlayerControl(skip, ack, room), {...skip, baseControlRevision: 6});
  assert.equal(pendingPlayerControl(skip, ack, snapshot(7, 'friend')), skip);
  assert.equal(pendingPlayerControl(skip, ack, {...room, sourceRevision: 1}), skip);
  const late = {...skip, sequence: 1};
  assert.equal(pendingPlayerControl(late, ack, room), late);
  const gap = acknowledgePlayerControl(play, control(2, 6, 'seeked'), snapshot(7, '2'));
  assert.equal(pendingPlayerControl(skip, gap, snapshot(7, '2')), skip);
  assert.equal(acknowledgePlayerControl(play, control(2, 5, 'seeked'), snapshot(6, 'friend')), null);
});


test('play after seeking can arrive during the seek acknowledgement without losing the play command', () => {
  const snapshot = {authority: 'server', sourceRevision: 0, controlRevision: 4, lastCommand: {id: 'seek'}};
  const sample = {position: 3, paused: true, rate: 1};
  const base = {baseControlRevision: 3, sourceRevision: 0};
  const seek = watchIntent(null, sample, {...base, event: 'seeked', sequence: 10, seekSerial: 5, commandId: 'seek'});
  const ack = acknowledgePlayerControl(null, seek, snapshot);
  const play = watchIntent(null, {...sample, paused: false}, {...base, event: 'play', sequence: 11, commandId: 'play'});
  assert.deepEqual(pendingPlayerControl(play, ack, snapshot), {...play, baseControlRevision: 4});
  assert.equal(pendingPlayerControl(play, ack, {...snapshot, controlRevision: 5, lastCommand: {id: 'friend'}}), play);
  assert.equal(pendingPlayerControl(play, ack, {...snapshot, sourceRevision: 1}), play);
  const stale = {...play, sequence: 9};
  assert.equal(pendingPlayerControl(stale, ack, snapshot), stale);
});
