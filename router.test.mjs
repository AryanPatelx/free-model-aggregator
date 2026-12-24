import {test} from 'node:test';
import assert from 'node:assert/strict';
import {catalog,createRouter} from './router.mjs';
const local='ollama/example', cloud='openrouter/example/a:free';
const ok=()=>Response.json({choices:[{message:{content:'ok'}}]});
test('catalog excludes unknown or billable pricing',async()=>{
  const data=[{id:'a:free',pricing:{prompt:'0',completion:0}},{id:'b:free',pricing:{prompt:0}},{id:'paid',pricing:{prompt:1,completion:1}}];
  assert.deepEqual((await catalog('openrouter',async()=>Response.json({data}))).map(m=>m.model),['openrouter/a:free']);
});
test('ollama catalog excludes cloud models but keeps local tags',async()=>{
  const data=[{id:'a:cloud'},{id:'b-cloud'},{id:'local:latest'}];
  assert.deepEqual((await catalog('ollama',async()=>Response.json({data}))).map(m=>m.model),['ollama/local:latest']);
});
test('catalog normalizes invalid context lengths to null',async()=>{
  const invalid=[0,-100,-1,'bad','8192','',null,undefined,NaN,Infinity,-Infinity,true,false,{},[]];
  const data=invalid.map((context_length,i)=>({id:'model'+i,context_length}));
  data.push({id:'missing'});
  const models=await catalog('ollama',async()=>({ok:true,json:async()=>({data})}));
  assert.deepEqual(models.map(m=>m.context),data.map(()=>null));
});
test('catalog sorts positive context lengths first in descending order',async()=>{
  const data=[
    {id:'small',context_length:4096},
    {id:'bad',context_length:'bad'},
    {id:'remote:cloud',context_length:256000},
    {id:'large',context_length:128000},
    {id:'zero',context_length:0},
    {id:'one',context_length:1},
    {id:'medium',context_length:8192},
    {id:'fraction',context_length:1.5},
  ];
  const models=await catalog('ollama',async()=>Response.json({data}));
  assert.deepEqual(models.map(({model,context})=>[model,context]),[
    ['ollama/large',128000],
    ['ollama/medium',8192],
    ['ollama/small',4096],
    ['ollama/fraction',1.5],
    ['ollama/one',1],
    ['ollama/bad',null],
    ['ollama/zero',null],
  ]);
});
test('catalog preserves models and treats malformed capability fields as unknown',async()=>{
  const data=[
    {id:'valid',supported_parameters:['tools'],architecture:{input_modalities:['image']}},
    {id:'object',supported_parameters:{},architecture:{input_modalities:{}}},
    {id:'string',supported_parameters:'tools',architecture:{input_modalities:'image'}},
    {id:'empty',supported_parameters:[],architecture:{input_modalities:[]}},
    {id:'missing'},
    {id:'mixed',supported_parameters:['tools'],architecture:{input_modalities:42}},
  ];
  const models=await catalog('ollama',async()=>Response.json({data}));
  assert.deepEqual(models.map(({model,tools,vision})=>[model,tools,vision]),[
    ['ollama/valid',true,true],
    ['ollama/object',null,null],
    ['ollama/string',null,null],
    ['ollama/empty',false,false],
    ['ollama/missing',null,null],
    ['ollama/mixed',true,null],
  ]);
});
test('fallback follows opt-in order without leaking credentials',async()=>{
  const calls=[];
  const chat=createRouter({key:'dummy',request:async(url,init)=>{
    calls.push([url,init.headers.Authorization,JSON.parse(init.body).model]);
    return calls.length===1?new Response('',{status:503}):ok();
  }});
  assert.equal((await chat([local,cloud],'test')).text,'ok');
  assert.deepEqual(calls,[['http://127.0.0.1:11434/v1/chat/completions',undefined,'example'],
    ['https://openrouter.ai/api/v1/chat/completions','Bearer dummy','example/a:free']]);
});
test('honor retry-after across requests, then recover',async()=>{
  let time=0, count=0;
  const chat=createRouter({now:()=>time,request:async()=>++count===1?
    new Response('',{status:429,headers:{'retry-after':'3'}}):ok()});
  await assert.rejects(chat([local],'test'),/429/);
  time=2999;
  await assert.rejects(chat([local],'test'),/cooling/);
  time=3000;
  assert.equal((await chat([local],'test')).text,'ok');
  assert.equal(count,2);
});
test('a failed or stalled body cleanup keeps the cooldown and the fallback',async()=>{
  for(const cancel of [()=>{throw Error('cleanup failed')},()=>new Promise(()=>{})]){
    let time=0;
    const calls=[];
    const chat=createRouter({key:'dummy',now:()=>time,request:async url=>{
      const source=url.includes('127.0.0.1')?'ollama':'openrouter';
      calls.push(source);
      return source==='ollama'&&time<30000?new Response(new ReadableStream({cancel}),{status:429,headers:{'retry-after':'30'}}):ok();
    }});
    const first=await chat([local,cloud],'test');
    assert.deepEqual([first.source,first.attempts],['openrouter',['ollama HTTP 429']]);
    time=29999;
    assert.deepEqual((await chat([local,cloud],'test')).attempts,['ollama cooling down']);
    time=30000;
    assert.equal((await chat([local,cloud],'test')).source,'ollama');
    assert.deepEqual(calls,['ollama','openrouter','openrouter','ollama']);
  }
});
test('a failed body cleanup does not hide an authorization error',async()=>{
  const calls=[];
  const chat=createRouter({key:'dummy',request:async url=>{
    calls.push(url);
    return new Response(new ReadableStream({cancel(){throw Error('cleanup failed')}}),{status:401});
  }});
  await assert.rejects(chat([local,cloud],'test'),/ollama HTTP 401/);
  assert.equal(calls.length,1);
});
test('stop on authorization errors or safety refusals',async()=>{
  for(const response of [new Response('',{status:401}),Response.json({choices:[{finish_reason:'content_filter'}]})]){
    let count=0;
    const chat=createRouter({key:'dummy',request:async()=>{count++;return response}});
    await assert.rejects(chat([local,cloud],'test'));
    assert.equal(count,1);
  }
});
test('preflight blocks non-free routes before first call',async()=>{
  let count=0;
  const chat=createRouter({key:'dummy',request:async()=>{count++;return ok()}});
  await assert.rejects(chat([local,'openrouter/paid'],'test'),/:free/);
  assert.equal(count,0);
});
test('network failure allows explicit fallback',async()=>{
  const chat=createRouter({key:'dummy',request:async url=>{
    if(url.includes('127.0.0.1')) throw Error('offline');
    return ok();
  }});
  assert.equal((await chat([local,cloud],'test')).source,'openrouter');
});
test('an answer that breaks off or is not JSON allows explicit fallback',async()=>{
  const broken=error=>()=>new Response(new ReadableStream({start(c){
    c.enqueue(new TextEncoder().encode('{"choices":['));
    c.error(error);
  }}));
  for(const first of [broken(new TypeError('terminated')),broken(new DOMException('timed out','TimeoutError')),
    ()=>new Response('{"choices":[{"mess'),()=>new Response('<html>bad gateway</html>')]){
    const chat=createRouter({key:'dummy',request:async url=>url.includes('127.0.0.1')?first():ok()});
    const answer=await chat([local,cloud],'test');
    assert.deepEqual([answer.source,answer.attempts],['openrouter',['ollama unreadable answer']]);
  }
});
test('a provider error inside a 200 answer follows the HTTP status rules',async()=>{
  const shapes=[error=>({error}),error=>({choices:[{finish_reason:'error',error,message:{content:'half an ans'}}]})];
  for(const shape of shapes){
    const run=async code=>{
      const calls=[];
      const chat=createRouter({key:'dummy',now:()=>0,request:async url=>{
        const source=url.includes('127.0.0.1')?'ollama':'openrouter';
        calls.push(source);
        return source==='openrouter'?Response.json(shape({code,message:'synthetic'})):ok();
      }});
      return {calls,ask:()=>chat([cloud,local],'test')};
    };
    for(const code of [408,500,502,'408','502']){
      const down=await run(code);
      assert.deepEqual((await down.ask()).attempts,['openrouter error '+code]);
    }
    for(const code of [429,'429']){
      const limited=await run(code);
      assert.deepEqual((await limited.ask()).attempts,['openrouter error 429']);
      assert.deepEqual((await limited.ask()).attempts,['openrouter cooling down']);
      assert.deepEqual(limited.calls,['openrouter','ollama','ollama']);
    }
    for(const code of [401,499,600,502.5,'Infinity','\u001b[2Joops',[502],{toString:1},undefined]){
      const stopped=await run(code);
      await assert.rejects(stopped.ask(),{message:'openrouter error '+([401,499].includes(code)?code:'without a valid code')});
      assert.deepEqual(stopped.calls,['openrouter']);
    }
  }
});
test('a refusal or failed authentication inside a 200 answer stops before the next model',async()=>{
  const retryable={code:502,message:'synthetic'};
  for(const [body,reason] of [
    [{error:{code:401}},/openrouter error 401/],
    [{error:{code:403}},/openrouter error 403/],
    [{error:retryable,choices:[{message:{refusal:'no'}}]},/declined/],
    [{choices:[{error:retryable,finish_reason:'content_filter'}]},/declined/]]){
    let count=0;
    const chat=createRouter({key:'dummy',request:async()=>{count++; return Response.json(body);}});
    await assert.rejects(chat([cloud,local],'test'),reason);
    assert.equal(count,1);
  }
});
test('unusable answers try each selected model once and no other',async()=>{
  const calls=[];
  const chat=createRouter({key:'dummy',request:async(url,init)=>{
    calls.push(JSON.parse(init.body).model);
    return calls.length===1?new Response('{"choices":[{"mess'):Response.json({error:{code:502}});
  }});
  await assert.rejects(chat([local,cloud],'test'),/unreadable answer.*openrouter error 502/);
  assert.deepEqual(calls,['example','example/a:free']);
});
test('an answer that finished with an error is never returned as text',async()=>{
  let count=0;
  const chat=createRouter({key:'dummy',request:async()=>{
    count++;
    return Response.json({choices:[{finish_reason:'error',message:{content:'half an ans'}}]});
  }});
  await assert.rejects(chat([cloud,local],'test'),/openrouter error without a valid code/);
  assert.equal(count,1);
});
test('overlapping rate limits keep the longer cooldown',async()=>{
  for(const limited of [wait=>new Response('',{status:429,headers:{'retry-after':wait}}),
    wait=>Response.json({error:{code:429}},{headers:{'retry-after':wait}})]){
    let time=0;
    const waiting=[];
    const chat=createRouter({now:()=>time,request:()=>waiting.length===2?ok():new Promise(done=>waiting.push(done))});
    const calls=[chat([local],'one'),chat([local],'two')].map(call=>assert.rejects(call,/429/));
    waiting[0](limited('30'));
    await calls[0];
    waiting[1](limited('1'));
    await calls[1];
    time=29999;
    await assert.rejects(chat([local],'three'),/cooling/);
  }
});
test('a null error field is not a provider error',async()=>{
  const chat=createRouter({request:async()=>Response.json({error:null,choices:[{error:null,message:{content:'ok'}}]})});
  assert.equal((await chat([local],'test')).text,'ok');
});
