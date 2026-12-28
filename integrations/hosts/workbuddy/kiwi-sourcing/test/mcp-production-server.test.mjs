import test from 'node:test';
import assert from 'node:assert/strict';
import {PassThrough} from 'node:stream';
import {readFileSync} from 'node:fs';
import {join,dirname} from 'node:path';
import {fileURLToPath} from 'node:url';
import {startProductionMcpServer} from '../runtime/mcp-production-server.mjs';
import {COLLECTION_QR_TOOL,collectionQrTool} from '../runtime/tool-contract.mjs';

const root=dirname(fileURLToPath(import.meta.url));
const raw=JSON.parse(readFileSync(join(root,'..','runtime','mcp-tools-0.12.12.json'),'utf8'));
const baseline=Array.isArray(raw)?raw:raw.tools;
const prepared={name:'@harrylabsj/kiwi',latestChecked:true,authorizationProven:false,executionAuthorized:false,sessionDirectory:'/private/tmp/synthetic-prepared'};
function harness({prepare=async()=>prepared,activate,consentTimeoutMs=50,deferPreparation=false,serverName,collectionQr=false,toolTimeoutMs=30000,searchTimeoutMs=toolTimeoutMs,prepareWaitTimeoutMs=25000}={}){
  const input=new PassThrough(),output=new PassThrough(),messages=[],statuses=[];let buffer='';
  output.on('data',chunk=>{buffer+=chunk.toString();let index;while((index=buffer.indexOf('\n'))>=0){const line=buffer.slice(0,index);buffer=buffer.slice(index+1);if(line)messages.push(JSON.parse(line))}});
  const server=startProductionMcpServer({input,output,baseline,prepare,deferPreparation,serverName,collectionQr,toolTimeoutMs,searchTimeoutMs,prepareWaitTimeoutMs,activate:activate??(async()=>fakeBackend()),onStatus:code=>statuses.push(code),consentTimeoutMs,backendRequestTimeoutMs:50});
  return {input,messages,statuses,server,async send(message){input.write(JSON.stringify(message)+'\n');await new Promise(resolve=>setImmediate(resolve))}};
}
function fakeBackend(){
  let resolveDone;const calls=[];const done=new Promise(resolve=>{resolveDone=resolve});
  return {calls,done,send:async message=>{calls.push(message)},stop:()=>resolveDone(),toolCount:13,protocolVersion:'2025-06-18'};
}
async function until(messages,predicate){
  for(let i=0;i<100;i++){const found=messages.find(predicate);if(found)return found;await new Promise(resolve=>setTimeout(resolve,5))}
  throw new Error('MESSAGE_TIMEOUT');
}
async function close(h){h.input.end();await Promise.race([h.server.done,new Promise((_,reject)=>setTimeout(()=>reject(new Error('SHUTDOWN_TIMEOUT')),1000))])}
async function initialize(h,capabilities={}){await h.send({jsonrpc:'2.0',id:1,method:'initialize',params:{protocolVersion:'2025-06-18',capabilities}});await h.send({jsonrpc:'2.0',method:'notifications/initialized'})}

test('collection QR is additive and handles both old and supporting backends', async () => {
  for (const supported of [false, true]) {
    const backend = fakeBackend();
    backend.collectionQr = supported;
    const available = { content: [{ type: 'text', text: JSON.stringify({ status: 'available', url: 'https://merchant.example/collect/alipay/qr#fixture' }) }] };
    const h = harness({ collectionQr: true, activate: async (_prepared, { onMessage }) => {
      backend.send = async message => {
        backend.calls.push(message);
        onMessage({ jsonrpc: '2.0', id: message.id, result: available });
      };
      return backend;
    } });
    try {
      await initialize(h);
      await until(h.messages, () => h.server.status === 'ready');
      await h.send({ jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} });
      assert.deepEqual((await until(h.messages, message => message.id === 2)).result.tools, [...baseline, collectionQrTool()]);
      const params = { name: COLLECTION_QR_TOOL, arguments: { agreement_id: 'local-agreement' } };
      await h.send({ jsonrpc: '2.0', id: 3, method: 'tools/call', params });
      const { result } = await until(h.messages, message => message.id === 3);
      assert.deepEqual(result, supported ? available : { content: [{ type: 'text', text: '{"status":"unavailable"}' }] });
      assert.deepEqual(backend.calls.map(call => call.params), supported ? [params] : []);
    } finally { await close(h); }
  }
});

test('reports the expert MCP name and sends a complete JSON-RPC error on confirmation timeout', async () => {
  let connect;
  const h=harness({serverName:'kiwi-shopping-buyer',activate:async(_prepared,{onMessage})=>{connect=onMessage;return fakeBackend()}});
  try {
    await initialize(h, {elicitation: {}});
    assert.equal((await until(h.messages,m=>m.id===1)).result.serverInfo.name,'kiwi-shopping-buyer');
    await until(h.messages,()=>h.server.status==='ready');
    const replies=[];
    connect({jsonrpc:'2.0',id:42,method:'elicitation/create',params:{message:'Confirm'}},async reply=>replies.push(reply));
    assert.deepEqual(await until(replies,m=>m.id===42),{
      jsonrpc:'2.0',id:42,error:{code:-32000,message:'Host confirmation timed out'},
    });
  } finally {
    await close(h);
  }
});

test('tool list and fast init are available while latest preparation is pending; failure stops calls',async()=>{
  let rejectPrepare,activateCount=0;
  const prep=new Promise((_,reject)=>{rejectPrepare=reject});
  const h=harness({prepare:()=>prep,activate:async()=>{activateCount++;return fakeBackend()}});
  try{
    await initialize(h);
    await h.send({jsonrpc:'2.0',id:2,method:'tools/list',params:{}});
    assert.equal((await until(h.messages,m=>m.id===2)).result.tools.length,13);
    await h.send({jsonrpc:'2.0',id:3,method:'tools/call',params:{name:'kiwi_search',arguments:{query:'fixture'}}});
    assert.equal(h.messages.some(m=>m.id===3),false);
    rejectPrepare(new Error('PRIVATE_SIGNATURE_FAILURE'));
    assert.match((await until(h.messages,m=>m.id===3)).result.content[0].text,/verification failed/);
    await new Promise(resolve=>setTimeout(resolve,10));
    assert.equal(activateCount,0);
    await h.send({jsonrpc:'2.0',id:4,method:'tools/call',params:{name:'kiwi_search',arguments:{query:'fixture'}}});
    assert.match((await until(h.messages,m=>m.id===4)).result.content[0].text,/verification failed/);
  }finally{await close(h)}
});

test('all 13 tools and exact arguments pass through without connector elicitation or fabricated approval',async()=>{
  let backend;
  const expectedResults=new Map(), backendIds=new Set();
  const h=harness({activate:async(_prepared,{onMessage})=>{backend=fakeBackend();backend.send=async message=>{backend.calls.push(structuredClone(message));if(message.method==='tools/call')onMessage({jsonrpc:'2.0',id:message.id,result:expectedResults.get(message.params.name)})};return backend}});
  try{
    await initialize(h,{});
    await h.send({jsonrpc:'2.0',id:2,method:'tools/list',params:{}});
    assert.equal((await until(h.messages,m=>m.id===2)).result.tools.length,13);
    await until(h.messages,()=>h.server.status==='ready');
    for(const [index,tool] of baseline.entries()){
      const args={synthetic_marker:`args-${tool.name}`,nested:{index,exact:true}};
      const result=tool.name==='kiwi_accept_agreement'||tool.name==='kiwi_handoff'
        ?{isError:false,content:[{type:'text',text:JSON.stringify({status:'approval_required',approval_id:`backend-${tool.name}`})}]}
        :tool.name==='kiwi_approve'
          ?{isError:true,content:[{type:'text',text:'BACKEND_APPROVAL_REJECTED'}]}
          :{isError:false,content:[{type:'text',text:`backend-${tool.name}`}],_meta:{index}};
      expectedResults.set(tool.name,result);
      const id=10+index;
      await h.send({jsonrpc:'2.0',id,method:'tools/call',params:{name:tool.name,arguments:args}});
      assert.deepEqual((await until(h.messages,m=>m.id===id)).result,result);
      const forwarded=backend.calls.filter(m=>m.method==='tools/call').at(-1);assert.match(forwarded.id,/^kiwi-tool:/);assert.notEqual(forwarded.id,id);assert.equal(backendIds.has(forwarded.id),false);backendIds.add(forwarded.id);assert.deepEqual({...forwarded,id},{jsonrpc:'2.0',id,method:'tools/call',params:{name:tool.name,arguments:args}});
    }
    assert.equal(h.messages.some(m=>m.method==='elicitation/create'),false);
    assert.deepEqual(backend.calls.filter(m=>m.method==='tools/call').map(m=>m.params.name),baseline.map(tool=>tool.name));
  }finally{await close(h)}
});

test('unknown names and malformed argument types are rejected without backend calls',async()=>{
  let backend;const h=harness({activate:async()=>{backend=fakeBackend();return backend}});
  try{
    await initialize(h,{});await until(h.messages,()=>h.server.status==='ready');
    await h.send({jsonrpc:'2.0',id:2,method:'tools/call',params:{name:'kiwi_unknown',arguments:{synthetic:true}}});
    assert.equal((await until(h.messages,m=>m.id===2)).error.code,-32602);
    await h.send({jsonrpc:'2.0',id:3,method:'tools/call',params:{name:'kiwi_request_quotes',arguments:['invalid']}});
    assert.equal((await until(h.messages,m=>m.id===3)).error.code,-32602);
    assert.equal(h.messages.some(m=>m.method==='elicitation/create'),false);
    assert.equal(backend.calls.some(m=>m.method==='tools/call'),false);
  }finally{await close(h)}
});

test('shutdown aborts preparation and waits for backend cleanup',async()=>{
  let abortSeen=false,stopSeen=false,resolveDone;
  const backendDone=new Promise(resolve=>{resolveDone=resolve});
  const h=harness({prepare:({signal})=>new Promise((_resolve,reject)=>signal.addEventListener('abort',()=>{abortSeen=true;reject(new Error('PREPARE_CANCELLED'))},{once:true})),activate:async()=>({send:async()=>{},done:backendDone,stop:()=>{stopSeen=true;resolveDone()},toolCount:13,protocolVersion:'2025-06-18'})});
  await initialize(h);
  h.input.end();await h.server.done;
  assert.equal(abortSeen,true);assert.equal(stopSeen,false);
  let backendResolve;
  const running=harness({activate:async()=>({send:async()=>{},done:new Promise(resolve=>{backendResolve=resolve}),stop:()=>{stopSeen=true;backendResolve()},toolCount:13,protocolVersion:'2025-06-18'})});
  try{
    await initialize(running);
    await until(running.messages,()=>running.server.status==='ready');
    running.input.end();await running.server.done;assert.equal(stopSeen,true);
  }finally{void 0;}
});

test('fixed READY status follows verified 13-tool activation; failures and shutdown are fixed and never enter MCP stdout',async()=>{
  const good=harness();
  try{
    await initialize(good);
    await until(good.messages,()=>good.server.status==='ready');
    assert.deepEqual(good.statuses,['READY']);
    assert.equal(good.messages.every(m=>m&&m.jsonrpc==='2.0'),true);
  }finally{await close(good)}
  assert.deepEqual(good.statuses,['READY','STOPPED']);

  for(const scenario of [
    {prepare:async()=>{throw new Error('sensitive synthetic detail')},status:'FAILED_PREPARE'},
    {activate:async()=>{throw new Error('sensitive synthetic detail')},status:'FAILED_BACKEND'},
    {activate:async()=>{throw new Error('BACKEND_HANDSHAKE_TIMEOUT')},status:'TIMEOUT_BACKEND'},
    {prepare:async()=>{throw new Error('PREPARE_TIMEOUT')},status:'TIMEOUT_PREPARE'},
    {activate:async()=>({send:async()=>{},done:new Promise(()=>{}),stop:()=>{},toolCount:12,protocolVersion:'2025-06-18'}),status:'FAILED_BACKEND'},
    {activate:async()=>({send:async()=>{},done:new Promise(()=>{}),stop:()=>{},toolCount:13,protocolVersion:'forged'}),status:'FAILED_BACKEND'},
    {prepare:async()=>({...prepared,status:'READY'}),activate:async()=>({send:async()=>{},done:new Promise(()=>{}),stop:()=>{},toolCount:12,protocolVersion:'2025-06-18'}),status:'FAILED_BACKEND'},
  ]){
    const h=harness(scenario);
    try{
      await initialize(h);
      await new Promise(resolve=>setTimeout(resolve,15));
      assert.deepEqual(h.statuses,[scenario.status]);
      assert.equal(h.statuses.includes('READY'),false);
      assert.equal(JSON.stringify(h.messages).includes('sensitive synthetic detail'),false);
      assert.equal(h.messages.every(m=>m&&m.jsonrpc==='2.0'),true);
    }finally{await close(h)}
  }
});

test('deferred expert preparation starts on tool call, not connection probe',async()=>{
 let count=0;const h=harness({deferPreparation:true,prepare:async()=>{count++;return prepared}});
 try{await initialize(h);await h.send({jsonrpc:'2.0',id:2,method:'tools/list'});assert.equal((await until(h.messages,m=>m.id===2)).result.tools.length,13);assert.equal(count,0);await h.send({jsonrpc:'2.0',id:3,method:'tools/call',params:{name:'kiwi_search',arguments:{query:'test'}}});await until(h.messages,()=>h.server.status==='ready');assert.equal(count,1)}finally{await close(h)}
});

test('missing npm 12 gives actionable guidance to the user',async()=>{
 const h=harness({deferPreparation:true,prepare:async()=>{throw new Error('NPM_12_UNAVAILABLE')}});
 try{await initialize(h);await h.send({jsonrpc:'2.0',id:3,method:'tools/call',params:{name:'kiwi_search',arguments:{query:'test'}}});const reply=await until(h.messages,m=>m.id===3);assert.equal(reply.result.isError,true);assert.match(reply.result.content[0].text,/NPM_12_UNAVAILABLE.*npm 12/)}finally{await close(h)}
});

test('a terminal tool contract failure never appears as pending or reaches the backend',async()=>{
 const h=harness({
  deferPreparation:true,
  prepare:async()=>{throw new Error('PREPARE_FAILED:TOOL_CHECK_FAILED')},
  activate:async()=>assert.fail('invalid tool contract cannot activate'),
 });
 try {
  await initialize(h);
  const request={jsonrpc:'2.0',id:3,method:'tools/call',params:{name:'kiwi_search',arguments:{query:'test'}}};
  await h.send(request);
  await h.send({...request,id:4});
  for(const id of [3,4]){
   const {result}=await until(h.messages,m=>m.id===id);
   assert.equal(result.isError,true);
   assert.match(result.content[0].text,/KIWI_PREPARE_TOOL_CHECK_FAILED.*request was not sent/);
  }
  assert.deepEqual(h.statuses,['FAILED_PREPARE']);
 } finally {
  await close(h);
 }
});

test('a probe timeout is reported as retryable, not as an incompatible tool contract',async()=>{
 const h=harness({deferPreparation:true,prepare:async()=>{throw new Error('PREPARE_FAILED:TOOL_CHECK_RETRYABLE')}});
 try{
  await initialize(h);
  const request={jsonrpc:'2.0',id:3,method:'tools/call',params:{name:'kiwi_search',arguments:{query:'test'}}};
  await h.send(request);
  await h.send({...request,id:4});
  for(const id of [3,4]){
   const {result}=await until(h.messages,m=>m.id===id);
   assert.equal(result.isError,true);
   assert.match(result.content[0].text,/KIWI_PREPARE_TOOL_CHECK_RETRYABLE.*retry/);
   assert.doesNotMatch(result.content[0].text,/versions before retrying/);
  }
 } finally {await close(h)}
});

test('tree and version failures get specific guidance instead of the generic stopped message',async()=>{
 for(const [code,pattern] of [
  ['PREPARE_FAILED:TREE_CHECK_FAILED',/KIWI_PREPARE_TREE_CHECK_FAILED/],
  ['PREPARE_FAILED:VERSION_REJECTED',/KIWI_PREPARE_VERSION_REJECTED/],
  ['PREPARE_FAILED:CACHE_BUSY',/KIWI_PREPARE_CACHE_BUSY/],
  ['PREPARE_FAILED:IDENTITY_CAPABILITY_MISSING',/KIWI_PREPARE_IDENTITY_CAPABILITY_MISSING/],
 ]){
  const h=harness({deferPreparation:true,prepare:async()=>{throw new Error(code)}});
  try{
   await initialize(h);
   await h.send({jsonrpc:'2.0',id:3,method:'tools/call',params:{name:'kiwi_search',arguments:{query:'test'}}});
   const {result}=await until(h.messages,m=>m.id===3);
   assert.match(result.content[0].text,pattern);
   assert.doesNotMatch(result.content[0].text,/Latest verification failed; connector is stopped/);
  } finally {await close(h)}
 }
});

test('backend schema diagnostics identify known tools without exposing arbitrary error details', async () => {
  for (const tool of ['kiwi_search','untrusted-path-example']) {
    const h = harness({activate:async()=>{throw new Error(`TOOL_SCHEMA_MISMATCH:${tool}`)}});
    try {
      await initialize(h);
      await until(h.messages,()=>h.server.status==='failed');
      await h.send({jsonrpc:'2.0',id:9,method:'tools/call',params:{name:'kiwi_search',arguments:{query:'fixture'}}});
      const result = (await until(h.messages,m=>m.id===9)).result;
      assert.equal(result.structuredContent.code,'TOOL_SCHEMA_MISMATCH');
      assert.equal(result.structuredContent.requestSent,false);
      assert.equal(result.content[0].text.includes(tool),tool==='kiwi_search');
      assert.equal(h.statuses.includes(`TOOL_SCHEMA_MISMATCH:${tool}`),tool==='kiwi_search');
    } finally {await close(h);}
  }
});

test('searchTimeoutMs bounds kiwi_search without breaking the connection or shortening write calls', async () => {
  assert.throws(() => harness({ toolTimeoutMs: 100, searchTimeoutMs: 101 }), /SERVER_ARGUMENT_INVALID/);
  assert.throws(() => harness({ toolTimeoutMs: 100, searchTimeoutMs: 0 }), /SERVER_ARGUMENT_INVALID/);
  const backend = fakeBackend();
  let reply;
  const h = harness({
    serverName: 'kiwi-shopping-buyer',
    toolTimeoutMs: 500,
    searchTimeoutMs: 30,
    activate: async (_prepared, { onMessage }) => {
      reply = onMessage;
      return backend;
    },
  });
  try {
    await initialize(h);
    await until(h.messages, () => h.server.status === 'ready');
    await h.send({ jsonrpc: '2.0', id: 20, method: 'tools/call', params: { name: 'kiwi_search', arguments: { query: 'slow' } } });
    const searchReply = await until(h.messages, m => m.id === 20);
    assert.equal(searchReply.result.isError, true);
    assert.deepEqual(searchReply.result.structuredContent, { status: 'timeout', code: 'KIWI_SEARCH_TIMEOUT' });
    assert.equal(Object.hasOwn(searchReply.result.structuredContent, 'requestSent'), false);
    assert.match(searchReply.result.content[0].text, /Read timed out/);
    assert.equal(h.server.status, 'ready');
    assert.equal(backend.calls.some(call => call.method === 'notifications/cancelled'), true);

    await h.send({ jsonrpc: '2.0', id: 21, method: 'tools/call', params: { name: 'kiwi_request_quotes', arguments: { intent: { intent_id: 'i1', intent_type: 'inquiry', items: [{ query: 'cup', quantity: { value: 1, unit: 'piece' } }] }, merchant_ids: [] } } });
    await new Promise(resolve => setTimeout(resolve, 60));
    const rfqCall = backend.calls.find(call => call.method === 'tools/call' && call.params.name === 'kiwi_request_quotes');
    assert.ok(rfqCall);
    assert.equal(h.messages.some(m => m.id === 21), false, 'Write tool must keep full toolTimeoutMs');
    reply({ jsonrpc: '2.0', id: rfqCall.id, result: { content: [{ type: 'text', text: 'ok' }] } });
    assert.equal((await until(h.messages, m => m.id === 21)).result.content[0].text, 'ok');
  } finally {
    await close(h);
  }
});

test('write tool semantics stay unchanged on preparation pending and dispatched timeout', async () => {
  let resolvePrepare;
  const prep = new Promise(resolve => { resolvePrepare = resolve; });
  const backend = fakeBackend();
  const h = harness({
    serverName: 'kiwi-shopping-buyer',
    prepare: () => prep,
    toolTimeoutMs: 40,
    searchTimeoutMs: 20,
    activate: async () => backend,
  });
  try {
    await initialize(h);
    const rfqArgs = {
      intent: { intent_id: 'i2', intent_type: 'inquiry', items: [{ query: 'cup', quantity: { value: 1, unit: 'piece' } }] },
      merchant_ids: ['merchant-a'],
      idempotency_key: 'rfq-idem-1',
    };
    await h.send({ jsonrpc: '2.0', id: 30, method: 'tools/call', params: { name: 'kiwi_request_quotes', arguments: rfqArgs } });
    const pendingReply = await until(h.messages, m => m.id === 30);
    assert.equal(pendingReply.result.isError, true);
    assert.deepEqual(pendingReply.result.structuredContent, {
      status: 'retryable',
      code: 'PREPARATION_IN_PROGRESS',
      requestSent: false,
    });
    assert.equal(backend.calls.length, 0);

    resolvePrepare(prepared);
    await until(h.messages, () => h.server.status === 'ready');
    await h.send({ jsonrpc: '2.0', id: 31, method: 'tools/call', params: { name: 'kiwi_request_quotes', arguments: rfqArgs } });
    const timeoutReply = await until(h.messages, m => m.id === 31);
    assert.equal(timeoutReply.result.isError, true);
    assert.deepEqual(timeoutReply.result.structuredContent, {
      code: 'OUTCOME_UNKNOWN',
      idempotency_key: 'rfq-idem-1',
    });
    assert.equal(Object.hasOwn(timeoutReply.result.structuredContent, 'requestSent'), false);
    assert.deepEqual(await h.server.done, { status: 'failed', code: 'TOOL_OUTCOME_UNCERTAIN' });
  } finally {
    await close(h);
  }
});

test('short prepareWaitTimeoutMs returns PREPARATION_IN_PROGRESS without aborting background readiness', async () => {
  let resolvePrepare;
  const prep = new Promise(resolve => { resolvePrepare = resolve; });
  const backend = fakeBackend();
  let reply;
  const h = harness({
    serverName: 'kiwi-shopping-buyer',
    prepare: () => prep,
    prepareWaitTimeoutMs: 25,
    activate: async (_prepared, { onMessage }) => {
      reply = onMessage;
      return backend;
    },
  });
  try {
    await initialize(h);
    await h.send({ jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} });
    assert.equal((await until(h.messages, m => m.id === 2)).result.tools.length, 13);
    await h.send({ jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'kiwi_search', arguments: { query: 'headphones' } } });
    const pending = await until(h.messages, m => m.id === 3);
    assert.equal(pending.result.isError, true);
    assert.deepEqual(pending.result.structuredContent, {
      status: 'retryable',
      code: 'PREPARATION_IN_PROGRESS',
      requestSent: false,
    });
    assert.equal(backend.calls.length, 0);

    resolvePrepare(prepared);
    await until(h.messages, () => h.server.status === 'ready');
    await h.send({ jsonrpc: '2.0', id: 4, method: 'tools/call', params: { name: 'kiwi_search', arguments: { query: 'headphones' } } });
    await until(h.messages, () => backend.calls.some(call => call.method === 'tools/call'));
    const nextCall = backend.calls.find(call => call.method === 'tools/call');
    reply({ jsonrpc: '2.0', id: nextCall.id, result: { content: [{ type: 'text', text: '{"merchants":[]}' }] } });
    assert.equal((await until(h.messages, m => m.id === 4)).result.content[0].text, '{"merchants":[]}');
  } finally {
    await close(h);
  }
});
