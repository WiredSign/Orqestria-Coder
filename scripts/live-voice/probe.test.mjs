import { test } from 'node:test';
import assert from 'node:assert/strict';
import { probeAllowed, classifyRealtime, safeEnvironment } from './probe.mjs';

test('probe requires explicit opt-in', () => {
  assert.equal(probeAllowed({}), false);
  assert.equal(probeAllowed({ ORQESTRIA_LIVE_POC: '1' }), true);
});
test('accepted startup is not a connected voice session', () => {
  assert.equal(classifyRealtime([{method:'thread/realtime/started'}]), 'unverified');
  assert.equal(classifyRealtime([{method:'thread/realtime/error',params:{message:'realtime conversation requires API key auth'}}]), 'api_key_required');
  assert.equal(classifyRealtime([{method:'thread/realtime/error',params:{message:'HTTP 403 forbidden'}}]), 'access_denied');
  assert.equal(classifyRealtime([{method:'thread/realtime/error',params:{message:'other'}}]), 'failed');
});
test('probe removes API credentials from child environment', () => {
  const env = safeEnvironment({PATH:'/bin',OPENAI_API_KEY:'secret',OPENAI_BASE_URL:'private',CODEX_API_KEY:'secret'});
  assert.deepEqual(env, {PATH:'/bin'});
});

test('audio evidence requires sent packets, received samples and non-silent output', async () => {
  const { hasAudioEvidence } = await import('./probe.mjs');
  assert.equal(hasAudioEvidence({sent:10,received:100,energy:0}), false);
  assert.equal(hasAudioEvidence({sent:0,received:100,energy:1}), false);
  assert.equal(hasAudioEvidence({sent:10,received:100,energy:1}), true);
  assert.equal(hasAudioEvidence({sent:10,received:100,energy:0,decodedPeak:0.12}), true);
  assert.equal(hasAudioEvidence({sent:10,received:100,energy:0,decodedPeak:0.00001}), false);
});

test('completed transcript uses final role-bearing parts, never partial or another thread', async () => {
  const { completedTranscripts } = await import('./probe.mjs');
  const events = [
    {method:'thread/realtime/transcript/delta', params:{threadId:'a',role:'assistant',delta:'wrong'}},
    {method:'thread/realtime/transcript/done', params:{threadId:'other',role:'assistant',text:'private'}},
    {method:'thread/realtime/transcript/done', params:{threadId:'a',role:'user',text:'Please say connection verified.'}},
    {method:'thread/realtime/transcript/done', params:{threadId:'a',role:'assistant',text:'Connection'}},
    {method:'thread/realtime/transcript/done', params:{threadId:'a',role:'assistant',text:' verified.'}},
  ];
  assert.deepEqual(completedTranscripts(events,'a'), {user:'Please say connection verified.',assistant:'Connection verified.'});
});

test('microphone permission is limited to the opted-in own main frame and audio only', async () => {
  const {allowMicrophone} = await import('./media-permission.cjs');
  const request = {enabled:true,ownUrl:'file:///poc.html',url:'file:///poc.html',mainFrame:true,permission:'media',mediaTypes:['audio']};
  assert.equal(allowMicrophone(request),true);
  for (const change of [{enabled:false},{url:'https://example.com'},{mainFrame:false},{permission:'display-capture'}, {mediaTypes:['audio','video']},{mediaTypes:[]},{mediaTypes:['unknown']}]) {
    assert.equal(allowMicrophone({...request,...change}),false);
  }
});

test('speech verification requires recognized input and matching answer, not just audio', async () => {
  const {speechOutcome} = await import('./probe.mjs');
  assert.equal(speechOutcome({audioVerified:true,expectedInputPhrase:false,expectedResponsePhrase:false}), 'audio_only_unverified_transcript');
  assert.equal(speechOutcome({audioVerified:true,expectedInputPhrase:true,expectedResponsePhrase:true}), 'synthetic_speech_verified');
  assert.equal(speechOutcome({audioVerified:false,expectedInputPhrase:true,expectedResponsePhrase:true}), 'audio_unverified');
});
