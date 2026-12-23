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
