import {expect,it} from 'vitest';
import {WindowsVoiceVision} from './windows-vision.js';

it('binds a fresh caption to one utterance and stops on source change',async()=>{
  const vision=new WindowsVoiceVision();
  let id:unknown;
  const capture=()=>vision.capture(e=>{id=e.id;},new AbortController().signal,'What is visible?');
  const result=()=>vision.receive({type:'jarvis.voice.visual.result',id,description:'A blue square',capturedAt:new Date().toISOString()});
  expect(capture()).toBeUndefined();
  vision.receive({type:'jarvis.voice.visual.source',source:'screen'});
  const first=capture();
  result();
  expect(await first).toMatchObject({source:'screen',description:'A blue square'});
  const next=capture();
  vision.receive({type:'jarvis.voice.visual.source'});
  result();
  expect((await next)?.description).toContain('unavailable');
  expect(capture()).toBeUndefined();
});
