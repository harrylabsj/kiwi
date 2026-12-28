import {createInterface} from 'node:readline';
import {randomUUID} from 'node:crypto';
import {PREPARE_ERROR_MESSAGES} from './prepare-error-codes.mjs';

import {COLLECTION_QR_TOOL,collectionQrTool,toolNames} from './tool-contract.mjs';
const PROTOCOL='2025-06-18';
const COLLECTION_QR_TOOL_TIMEOUT_MS = 40_000;
const READ_ONLY_TOOLS=new Set(['kiwi_search','kiwi_get_task','kiwi_get_agreement','kiwi_list_follows','kiwi_get_follow_updates','kiwi_get_procurement','kiwi_get_comparison',COLLECTION_QR_TOOL]);
const LOCAL_CASE_OPERATIONS = new Set(['register_group', 'create', 'revise', 'record_external_decision', 'set_state']);
function canWaitForBackend(profile, name, args) {
  if (READ_ONLY_TOOLS.has(name)) return true;
  if (profile !== 'company-procurement-v1' || typeof args.request_id !== 'string' || !args.request_id.trim()) return false;
  if (name === 'kiwi_prepare_procurement') return LOCAL_CASE_OPERATIONS.has(args.operation);
  return name === 'kiwi_compare_quotes';
}
const unavailable=text=>({isError:true,content:[{type:'text',text}]});
const preparationPending=text=>({isError:true,structuredContent:{status:'retryable',code:'PREPARATION_IN_PROGRESS',requestSent:false},content:[{type:'text',text}]});
const pendingToolMessage='PREPARATION_IN_PROGRESS: Verification is still running in this connection. The request was not sent. Retry in the same connection after it is ready; reconnecting can interrupt verification.';
const responseError=(id,code,message)=>({jsonrpc:'2.0',id,error:{code,message}});
// Transparent MCP transport only. Business policy, scope, approval, and action
// outcomes belong to the verified Kiwi backend / calling expert. This adapter
// must not invent approval, call kiwi_approve, or block a listed business tool.
export function startProductionMcpServer({input,output,baseline,prepare,activate,profile='legacy13',collectionQr=false,locale='en',serverName='kiwi-sourcing-production-launcher',onStatus=()=>{},onProtocolDiagnostic=()=>{},backendRequestTimeoutMs=30000,toolTimeoutMs=30000,searchTimeoutMs=toolTimeoutMs,prepareWaitTimeoutMs=25000,deferPreparation=false}){
  const KNOWN=new Set(toolNames(profile));
  if(!input||!output||!Array.isArray(baseline)||baseline.length!==KNOWN.size||typeof prepare!=='function'||typeof activate!=='function'||backendRequestTimeoutMs<1||toolTimeoutMs<1||searchTimeoutMs<1||searchTimeoutMs>toolTimeoutMs||prepareWaitTimeoutMs<0||prepareWaitTimeoutMs>=30000)throw new Error('SERVER_ARGUMENT_INVALID');
  const baselineByName=new Map(baseline.map(tool=>[tool?.name,tool]));
  if(baselineByName.size!==KNOWN.size||[...baselineByName.keys()].some(name=>!KNOWN.has(name)))throw new Error('TOOL_BASELINE_INVALID');
  const abort=new AbortController(),reader=createInterface({input,crlfDelay:Infinity});
  let preparationCode='PREPARE_FAILED';
  let preparationErrorMessage='Latest verification failed; connector is stopped.';
  let phase='preparing',hostInitialized=false,hostReady=false,hostCanElicit=false,clientProtocolVersionClass='NOT_OBSERVED',backend,stopped=false,stopping=false,preparedResult,runTask,finishTask;
  const status=code=>{try{onStatus(code)}catch{void 0;}};
  const protocolDiagnostic=state=>{try{onProtocolDiagnostic({clientProtocolVersionClass,negotiatedProtocolVersion:PROTOCOL,state})}catch{void 0;}};
  let resolveHostReady;const hostReadyPromise=new Promise(resolve=>{resolveHostReady=resolve});
  const backendRequests=new Map(),activeToolCalls=new Map(),queuedToolCalls=new Map(),backendToolIds=new Map(),passthroughBackendIds=new Map(),timedOutClientIds=new Set(),settledToolCalls=new Set();
  let resolveDone;const done=new Promise(resolve=>{resolveDone=resolve});
  // write(false) accepted the frame. Resume in order when the host drains.
  const outputQueue = [];
  let waitingForDrain = false, queuedBytes = 0, outputBroken = false;
  const writeFrame = frame => {
    if (!output.write(frame)) {
      waitingForDrain = true;
      output.once('drain', flushOutput);
    }
  };
  function flushOutput() {
    waitingForDrain = false;
    try {
      while (outputQueue.length && !waitingForDrain && !outputBroken) {
        const frame = outputQueue.shift();
        queuedBytes -= Buffer.byteLength(frame);
        writeFrame(frame);
      }
    } catch { outputError(); }
  }
  const emit = message => {
    if (outputBroken) return;
    const frame = JSON.stringify(message) + '\n';
    try {
      if (!waitingForDrain) return writeFrame(frame);
      queuedBytes += Buffer.byteLength(frame);
      if (queuedBytes > 4 * 1024 * 1024) {
        outputBroken = true;
        outputQueue.length = 0;
        fail('OUTPUT_QUEUE_LIMIT');
      } else outputQueue.push(frame);
    } catch { outputError(); }
  };
  function interrupted(pending) {
    const {name, arguments: args} = pending.message.params;
    if (READ_ONLY_TOOLS.has(name)) return unavailable('Read interrupted; retry the query when connected.');
    const unknown = pending.sent;
    const localRequestId = canWaitForBackend(profile, name, args ?? {}) ? args?.request_id : undefined;
    const retry = localRequestId
      ? 'Outcome unknown. Reconnect and retry the same operation with the original request_id.'
      : 'Outcome unknown. Check the task before retrying; keep the original idempotency key.';
    return {
      ...unavailable(unknown ? retry : 'Request was not sent.'),
      structuredContent: {
        code: unknown ? 'OUTCOME_UNKNOWN' : 'REQUEST_NOT_SENT',
        ...(unknown ? {} : {requestSent:false}),
        ...(localRequestId ? {request_id:localRequestId} : {}),
        ...(typeof args?.task_id === 'string' ? {task_id:args.task_id} : {}),
        ...(typeof args?.idempotency_key === 'string' ? {idempotency_key:args.idempotency_key} : {}),
      },
    };
  }
  function expireCall(callKey, pending) {
    if (!activeToolCalls.has(callKey)) return;
    remember(timedOutClientIds,callKey);
    if (!pending.sent) {
      queuedToolCalls.delete(callKey);
      answerTool(pending.id,preparationPending(pendingToolMessage));
      return;
    }
    const readOnly = READ_ONLY_TOOLS.has(pending.message.params.name);
    if (readOnly && pending.backendId !== undefined) {
      void sendBackend({jsonrpc:'2.0',method:'notifications/cancelled',params:{requestId:pending.backendId}}).catch(()=>{});
    }
    if (pending.message.params.name === COLLECTION_QR_TOOL) {
      answerTool(pending.id,{content:[{type:'text',text:JSON.stringify({status:'transport_timeout',
        message:locale==='zh'?'查询收款码超时，未收到商家结果。':'Collection QR lookup timed out.'})}]});
      return;
    }
    if (pending.message.params.name === 'kiwi_search') {
      answerTool(pending.id,{
        ...unavailable('Read timed out; retry the query.'),
        structuredContent:{status:'timeout',code:'KIWI_SEARCH_TIMEOUT',requestSent:true},
      });
      return;
    }
    answerTool(pending.id,readOnly ? unavailable('Read timed out; retry the query.') : interrupted(pending));
    if (!readOnly) fail('TOOL_OUTCOME_UNCERTAIN');
  }
  const startupFailure = () => ({
    ...unavailable(preparationErrorMessage),
    structuredContent:{code:preparationCode,requestSent:false},
  });
  const sendBackend=async message=>{
    if(!backend||phase!=='ready'||abort.signal.aborted)throw new Error('BACKEND_UNAVAILABLE');
    await backend.send(message);
  };
  const backendKey=id=>`${typeof id}:${String(id)}`;
  const releaseBackendTool=id=>{if(id!==undefined)backendToolIds.delete(backendKey(id))};
  const rememberPassthrough=(backendId,record)=>{
    const key=backendKey(backendId);passthroughBackendIds.set(key,record);
    if(passthroughBackendIds.size>128)passthroughBackendIds.delete(passthroughBackendIds.keys().next().value);
  };
  const answerTool=(id,result)=>{const callKey=`${typeof id}:${String(id)}`,pending=activeToolCalls.get(callKey);if(pending){clearTimeout(pending.timer);releaseBackendTool(pending.backendId)}activeToolCalls.delete(callKey);emit({jsonrpc:'2.0',id,result})};
  // Every tools/call goes to the backend under a connector-owned id. A late or
  // duplicated backend response can therefore never satisfy a later host
  // request that legally reuses the original host id.
  async function sendToolCall(pending){
    if(pending.message.params.name===COLLECTION_QR_TOOL&&backend.collectionQr!==true){
      answerTool(pending.id,{content:[{type:'text',text:JSON.stringify({status:'unavailable'})}]});
      return;
    }
    const backendId=`kiwi-tool:${randomUUID()}`,callKey=`${typeof pending.id}:${String(pending.id)}`;
    pending.backendId=backendId;backendToolIds.set(backendKey(backendId),callKey);
    try{await sendBackend({...pending.message,id:backendId})}
    catch{releaseBackendTool(backendId);if(activeToolCalls.get(callKey)===pending)answerTool(pending.id,interrupted(pending))}
  }
  function fail(code){
    if(stopped)return;stopped=true;phase='failed';status(code==='BACKEND_EXITED'?'BACKEND_EXITED':code==='BACKEND_FAILED'?'BACKEND_FAILED':'FAILED_RUNTIME');abort.abort();resolveHostReady(false);
    for(const pending of activeToolCalls.values()){clearTimeout(pending.timer);emit({jsonrpc:'2.0',id:pending.id,result:interrupted(pending)})}activeToolCalls.clear();queuedToolCalls.clear();backendToolIds.clear();passthroughBackendIds.clear();
    for(const pending of backendRequests.values()){clearTimeout(pending.timer);void pending.send(responseError(pending.backendId,-32603,'Host request ended.'))}
    backendRequests.clear();void settleExit('failed',code);
  }
  function settleExit(status,code){
    if(finishTask)return finishTask;
    finishTask=(async()=>{
      abort.abort();try{backend?.stop()}catch{void 0;}try{reader.close()}catch{void 0;}
      await Promise.all([runTask,backend?.done].filter(Boolean).map(p=>Promise.resolve(p).catch(()=>{})));
      resolveDone({status,...(code?{code}:{})});
    })();return finishTask;
  }
  function remember(set,value){set.add(value);if(set.size>128)set.delete(set.values().next().value)}
  function finishBackendRequest(hostId,message){
    const pending=backendRequests.get(hostId);if(!pending)return;
    clearTimeout(pending.timer);backendRequests.delete(hostId);
    const forwarded={...message,id:pending.backendId};void pending.send(forwarded).catch(()=>fail('BACKEND_WRITE_FAILED'));
  }
  async function onHostLine(line){
    if(Buffer.byteLength(line)>1024*1024){fail('INPUT_TOO_LARGE');return}
    let message;try{message=JSON.parse(line)}catch{emit(responseError(null,-32700,'Invalid JSON'));return}
    if(!message||typeof message!=='object'||Array.isArray(message)||message.jsonrpc!=='2.0'){emit(responseError(null,-32600,'Invalid request'));return}
    const hasId=Object.hasOwn(message,'id'),validId=typeof message.id==='string'||(typeof message.id==='number'&&Number.isSafeInteger(message.id));
    if(message.method===undefined){
      if(!hasId||!validId||Object.hasOwn(message,'result')===Object.hasOwn(message,'error')){emit(responseError(null,-32600,'Invalid response'));return}
      if(backendRequests.has(message.id))return finishBackendRequest(message.id,message);
      // Host responses are only meaningful for elicitation requests that are
      // still pending with the backend. Late, duplicate, or unknown ids are
      // ignored: they must never satisfy a tool call or reach the backend.
      return;
    }
    if(typeof message.method!=='string'){if(hasId)emit(responseError(validId?message.id:null,-32600,'Invalid request'));return}
    if(message.method==='initialize'){
      if(!hasId||!validId||hostInitialized){emit(responseError(validId?message.id:null,-32600,'Invalid initialize request'));return}
      const requestedVersion=message.params?.protocolVersion;
      if(typeof requestedVersion!=='string'||requestedVersion.length===0){clientProtocolVersionClass=requestedVersion===undefined?'MISSING':'INVALID';protocolDiagnostic('INVALID_INITIALIZE');emit(responseError(message.id,-32602,'Invalid initialize parameters'));return}
      clientProtocolVersionClass=requestedVersion===PROTOCOL?'EXACT_MATCH':'UNSUPPORTED_COUNTEROFFER';
      const elicitation=message.params?.capabilities?.elicitation;
      const isRecord=value=>Boolean(value&&typeof value==='object'&&!Array.isArray(value));
      if(isRecord(elicitation)){
        if(Object.hasOwn(elicitation,'form'))hostCanElicit=isRecord(elicitation.form);
        else if(Object.hasOwn(elicitation,'url'))hostCanElicit=false;
        else hostCanElicit=Object.keys(elicitation).length===0;
      }else hostCanElicit=false;
      hostInitialized=true;protocolDiagnostic(clientProtocolVersionClass==='EXACT_MATCH'?'MATCHED':'COUNTEROFFER_SENT');
      emit({jsonrpc:'2.0',id:message.id,result:{protocolVersion:PROTOCOL,capabilities:{tools:{}},serverInfo:{name:serverName,version:'1.0.0'}}});return;
    }
    if(!hostInitialized){if(hasId&&validId)emit(responseError(message.id,-32002,'Initialize first'));return}
    if(message.method==='notifications/initialized'){
      if(hostInitialized&&!hostReady){hostReady=true;protocolDiagnostic('CLIENT_ACCEPTED_NEGOTIATED_VERSION');resolveHostReady(true)}
      return;
    }
    if(message.method==='notifications/cancelled'){
      const id=message.params?.requestId;
      const callKey=`${typeof id}:${String(id)}`,pending=activeToolCalls.get(callKey);
      if(pending){clearTimeout(pending.timer);activeToolCalls.delete(callKey);queuedToolCalls.delete(callKey);remember(timedOutClientIds,callKey);const backendId=pending.backendId;releaseBackendTool(backendId);if(pending.sent&&backendId!==undefined){void sendBackend({jsonrpc:'2.0',method:'notifications/cancelled',params:{requestId:backendId}}).catch(()=>{});if(!READ_ONLY_TOOLS.has(pending.message.params.name))fail('TOOL_OUTCOME_UNCERTAIN')}}
      return;
    }
    if(!hasId){if(message.method==='tools/call')return;return}
    if(!validId){emit(responseError(null,-32600,'Invalid request id'));return}
    if(message.method==='ping'){emit({jsonrpc:'2.0',id:message.id,result:{}});return}
    if(message.method==='tools/list'){
      if(phase==='failed'){emit({jsonrpc:'2.0',id:message.id,error:{code:-32000,message:preparationErrorMessage,data:{code:preparationCode}}});return}
      const tools=structuredClone(baseline);
      if(collectionQr)tools.push(collectionQrTool(locale));
      emit({jsonrpc:'2.0',id:message.id,result:{tools}});return;
    }
    if(message.method==='tools/call'){
      const name=message.params?.name,args=message.params?.arguments??{};
      if(typeof name!=='string'||(!KNOWN.has(name)&&!(collectionQr&&name===COLLECTION_QR_TOOL))||!args||typeof args!=='object'||Array.isArray(args)){emit(responseError(message.id,-32602,'Invalid tool request'));return}
      if(Buffer.byteLength(JSON.stringify(message))>256*1024){emit({jsonrpc:'2.0',id:message.id,result:unavailable('Tool request exceeds the supported size; action stopped.')});return}
      if(deferPreparation&&!runTask&&!stopped)runTask=run();
      const callKey=`${typeof message.id}:${String(message.id)}`;if(activeToolCalls.has(callKey)){fail('DUPLICATE_REQUEST_ID');return}
      timedOutClientIds.delete(callKey);settledToolCalls.delete(callKey);
      const callTimeoutMs=name===COLLECTION_QR_TOOL
        ? Math.max(toolTimeoutMs,COLLECTION_QR_TOOL_TIMEOUT_MS)
        : name==='kiwi_search'
          ? searchTimeoutMs
          : toolTimeoutMs;
      const pending={id:message.id,message,timer:null,sent:false,deadline:Date.now()+callTimeoutMs};
      pending.timer=setTimeout(()=>expireCall(callKey,pending),callTimeoutMs);pending.timer.unref?.();activeToolCalls.set(callKey,pending);
      if(phase==='preparing'){
        if(canWaitForBackend(profile,name,args)&&prepareWaitTimeoutMs>0&&queuedToolCalls.size<32){
          clearTimeout(pending.timer);pending.timer=setTimeout(()=>{
            if(!activeToolCalls.has(callKey)||pending.sent)return;
            remember(timedOutClientIds,callKey);queuedToolCalls.delete(callKey);
            answerTool(message.id,preparationPending(pendingToolMessage));
          },Math.min(prepareWaitTimeoutMs,Math.max(1,pending.deadline-Date.now())));pending.timer.unref?.();queuedToolCalls.set(callKey,pending);
        }else answerTool(message.id,preparationPending('PREPARATION_IN_PROGRESS: Verification is still running; this request was not sent. Retry once the connector is ready.'));
        return;
      }
      if(phase!=='ready'){answerTool(message.id,startupFailure());return}
      pending.sent=true;await sendToolCall(pending);return;
    }
    if(message.method==='logging/setLevel'||message.method==='resources/list'||message.method==='prompts/list'){
      if(phase==='ready'){
        // Passthrough methods use a connector-owned id too: the host may legally
        // reuse a settled tools/call id here, and a late response from another
        // method must never be matched by that host id.
        const backendId=`kiwi-passthrough:${randomUUID()}`;
        rememberPassthrough(backendId,{hostId:message.id});
        try{await sendBackend({...message,id:backendId})}
        catch{passthroughBackendIds.delete(backendKey(backendId));emit(responseError(message.id,-32603,'Backend unavailable'))}
        return;
      }
    }
    emit(responseError(message.id,-32601,'Method not supported'));
  }
  function onBackendMessage(message,sendResponse){
    if(stopped)return;
    if(!message||typeof message!=='object'||Array.isArray(message)){emit(message);return}
    if(Object.hasOwn(message,'method')&&Object.hasOwn(message,'id')){
      if(message.method!=='elicitation/create'){
        void sendResponse(responseError(message.id,-32601,'Server request not supported by the verified host adapter')).catch(()=>fail('BACKEND_WRITE_FAILED'));return;
      }
      if(profile==='company-procurement-v1'&&!hostCanElicit){void sendResponse(responseError(message.id,-32601,'Host does not support interactive confirmation')).catch(()=>fail('BACKEND_WRITE_FAILED'));return;}
      if(backendRequests.size>=16){void sendResponse(responseError(message.id,-32000,'Host request capacity exceeded')).catch(()=>fail('BACKEND_WRITE_FAILED'));return;}
      const hostId=`kiwi-backend:${randomUUID()}`,timer=setTimeout(()=>finishBackendRequest(hostId,responseError(hostId,-32000,'Host confirmation timed out')),backendRequestTimeoutMs);timer.unref?.();
      backendRequests.set(hostId,{backendId:message.id,timer,send:sendResponse});emit({...message,id:hostId});return;
    }
    if(!Object.hasOwn(message,'method')&&Object.hasOwn(message,'id')){
      const validId=typeof message.id==='string'||(typeof message.id==='number'&&Number.isSafeInteger(message.id));
      if(!validId||Object.hasOwn(message,'result')===Object.hasOwn(message,'error'))return;
      const backendCallKey=backendToolIds.get(backendKey(message.id));
      if(backendCallKey!==undefined){
        backendToolIds.delete(backendKey(message.id));
        const pending=activeToolCalls.get(backendCallKey);
        if(!pending||pending.backendId!==message.id||!pending.sent)return;
        clearTimeout(pending.timer);activeToolCalls.delete(backendCallKey);queuedToolCalls.delete(backendCallKey);remember(settledToolCalls,backendCallKey);
        emit({...message,id:pending.id});return;
      }
      const passthroughKey=backendKey(message.id),passthrough=passthroughBackendIds.get(passthroughKey);
      if(passthrough!==undefined){
        passthroughBackendIds.delete(passthroughKey);
        emit({...message,id:passthrough.hostId});return;
      }
      const callKey=`${typeof message.id}:${String(message.id)}`;
      if(timedOutClientIds.delete(callKey)||settledToolCalls.has(callKey))return;
      // A response matching no in-flight backend tool call, forwarded client
      // request, or passthrough request is late, duplicated, or unsolicited:
      // never forward it to the host.
      return;
    }
    emit(message);
  }
  const lineHandler=line=>{void onHostLine(line).catch(()=>fail('PROTOCOL_HANDLER_FAILED'))};
  const outputError=()=>{outputBroken=true;outputQueue.length=0;fail('OUTPUT_STREAM_FAILED')};
  reader.on('line',lineHandler);reader.once('close',()=>shutdown());input.once('error',()=>shutdown());output.once('error',outputError);
  async function run(){
    try{
      let prepared;
      try {
        prepared=await prepare({signal:abort.signal});
      } catch (error) {
        const message=error?.message??'';
        const code=message==='CACHE_STATE_INVALID'?'PREPARE_FAILED:CACHE_STATE_INVALID':message;
        preparationErrorMessage=PREPARE_ERROR_MESSAGES.get(code)??preparationErrorMessage;
        preparationCode=message==='PREPARE_TIMEOUT'?'TIMEOUT_PREPARE':'FAILED_PREPARE';
        status(preparationCode);
        throw new Error('PREPARE_FAILED',{cause:error});
      }
      if(stopped||abort.signal.aborted)return;
      preparedResult=prepared;
      const initialized=await Promise.race([hostReadyPromise,new Promise(resolve=>abort.signal.addEventListener('abort',()=>resolve(false),{once:true}))]);
      if(!initialized||stopped||abort.signal.aborted)return;
      let active;
      try{active=await activate(prepared,{signal:abort.signal,clientCapabilities:{elicitation:hostCanElicit},onMessage:onBackendMessage})}catch(error){const reason = error?.message;
        const publicReasons = ['BACKEND_DEPENDENCY_FAILED','BACKEND_STOPPED','BACKEND_START_FAILED','BACKEND_PROTOCOL_MISMATCH','BACKEND_TOOL_LIST_INVALID','BACKEND_WRITE_FAILED','TOOL_SET_MISMATCH'];
        preparationCode = reason === 'BACKEND_HANDSHAKE_TIMEOUT' ? 'TIMEOUT_BACKEND'
          : publicReasons.includes(reason) ? reason
          : reason?.startsWith?.('TOOL_SCHEMA_MISMATCH:') ? 'TOOL_SCHEMA_MISMATCH' : 'FAILED_BACKEND';
        const tool = preparationCode === 'TOOL_SCHEMA_MISMATCH' ? reason.slice('TOOL_SCHEMA_MISMATCH:'.length) : undefined;
        const diagnostic = KNOWN.has(tool) ? `${preparationCode}:${tool}` : preparationCode;
        preparationErrorMessage = `${diagnostic}: Backend verification failed; reconnect after checking the expert installation.`;
        // 只发一个状态：先后两个 status 会让只保留末态的 host 丢掉出错工具名。
        status(diagnostic);throw new Error('BACKEND_VERIFY_FAILED',{cause:error})}
      if(stopped||abort.signal.aborted){active?.stop?.();return}
      if(!active||typeof active.send!=='function'||!active.done||typeof active.stop!=='function'||active.toolCount!==KNOWN.size||active.protocolVersion!==PROTOCOL){preparationCode='FAILED_BACKEND';preparationErrorMessage='FAILED_BACKEND: Invalid backend handle; reconnect after checking the expert installation.';status(preparationCode);active?.stop?.();throw new Error('BACKEND_HANDLE_INVALID')}
      backend=active;phase='ready';status('READY');
      for(const [key,pending] of queuedToolCalls){
        queuedToolCalls.delete(key);if(!activeToolCalls.has(key))continue;
        if(abort.signal.aborted||Date.now()>=pending.deadline){remember(timedOutClientIds,key);answerTool(pending.id,preparationPending('PREPARATION_IN_PROGRESS: Verification finished after the bounded request window; this request was not sent. Retry it once the connector is ready.'));continue}
        clearTimeout(pending.timer);pending.timer=setTimeout(()=>expireCall(key,pending),pending.deadline-Date.now());pending.timer.unref?.();
        if(!activeToolCalls.has(key)||abort.signal.aborted||Date.now()>=pending.deadline){pending.sent=false;remember(timedOutClientIds,key);answerTool(pending.id,preparationPending('PREPARATION_IN_PROGRESS: Verification finished after the bounded request window; this request was not sent. Retry it once the connector is ready.'));continue}
        pending.sent=true;await sendToolCall(pending)
      }
      active.done.then(()=>{if(!stopped)fail('BACKEND_EXITED')}).catch(()=>{if(!stopped)fail('BACKEND_FAILED')});
    }catch{if(!stopped){phase='failed';for(const pending of [...activeToolCalls.values()])answerTool(pending.id,startupFailure());queuedToolCalls.clear();backendToolIds.clear();passthroughBackendIds.clear()}}
  }
  if(!deferPreparation)runTask=run();
  function shutdown(){
    if(stopped||stopping)return finishTask;
    if(phase==='failed'){fail(preparationCode);return finishTask}
    stopping=true;stopped=true;phase='stopped';status('STOPPED');abort.abort();resolveHostReady(false);
    for(const pending of activeToolCalls.values())clearTimeout(pending.timer);activeToolCalls.clear();queuedToolCalls.clear();backendToolIds.clear();passthroughBackendIds.clear();
    for(const p of backendRequests.values()){clearTimeout(p.timer);void p.send(responseError(p.backendId,-32603,'Connector stopped.'))}backendRequests.clear();
    return settleExit('stopped');
  }
  return {done,shutdown,get status(){return phase},get prepared(){return preparedResult}};
}
