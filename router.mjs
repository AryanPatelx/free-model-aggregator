const bases = {
  ollama: 'http://127.0.0.1:11434/v1',
  openrouter: 'https://openrouter.ai/api/v1'
};
function check(source) {
  if (!Object.hasOwn(bases, source)) throw Error('Expected ollama or openrouter.');
}
// Shared by catalog discovery and chat routing so cloud models never slip through either path.
const isCloudOllama = model => /(:cloud|-cloud)$/.test(model);
export async function catalog(source, request = fetch) {
  check(source);
  const res = await request(bases[source]+'/models', {redirect:'error', signal:AbortSignal.timeout(12000)});
  if (!res.ok) throw Error(source+' catalog HTTP '+res.status);
  const {data} = await res.json();
  if (!Array.isArray(data)) throw Error('Malformed model list');
  return data.filter(m => typeof m?.id === 'string' && (source === 'ollama' ? !isCloudOllama(m.id) :
    (m.id.endsWith(':free') && ['prompt','completion'].every(k=>['0',0].includes(m.pricing?.[k])))))
    .map(m=>({model:source+'/'+m.id, context:m.context_length??null,
      tools:m.supported_parameters?.includes('tools')??null,
      vision:m.architecture?.input_modalities?.includes('image')??null}))
    .sort((a,b)=>(b.context??0)-(a.context??0));
}

export function createRouter({request=fetch, key=process.env.OPENROUTER_API_KEY, now=Date.now, timeout=30000}={}) {
  const blocked = new Map();
  return async function chat(models, text) {
    if (!Array.isArray(models)||!models.length||typeof text!=='string'||!text.trim()) throw Error('Provide model IDs and a text prompt.');
    const plan = [...new Set(models)].map(id=>{
      const [source,...rest]=id.split('/');
      check(source);
      const model=rest.join('/');
      if (!model.trim() || /\s/.test(model)) throw Error('Invalid model ID');
      if (source==='openrouter' && (!model.endsWith(':free') || !key)) throw Error('Use an explicit :free model and set OPENROUTER_API_KEY.');
      if (source==='ollama' && isCloudOllama(model)) throw Error('Choose a local Ollama model.');
      return {source,model};
    });
    const attempts=[];
    for (const {source,model} of plan) {
      if (blocked.get(source)>now()) { attempts.push(source+' cooling down'); continue; }
      const headers={'Content-Type':'application/json'};
      if (source==='openrouter') headers.Authorization='Bearer '+key;
      const body={model, messages:[{role:'user',content:text}],stream:false};
      let res;
      try {
        res=await request(bases[source]+'/chat/completions',{method:'POST',redirect:'error',headers,
          body:JSON.stringify(body),signal:AbortSignal.timeout(timeout)});
      } catch { attempts.push(source+' network failure'); continue; }
      if (!res.ok) {
        // Best effort: a cleanup that fails or stalls must not hide the status or hold up the fallback.
        void res.body?.cancel().catch(()=>{});
        if (res.status===429) {
          const raw=res.headers.get('retry-after')?.trim();
          const ms=raw && /^\d+$/.test(raw) ? Number(raw)*1000 : Date.parse(raw)-now();
          blocked.set(source,now()+(Number.isFinite(ms)?Math.max(ms,1000):60000));
        } else if (res.status<500 && res.status!==408) throw Error(source+' HTTP '+res.status);
        attempts.push(source+' HTTP '+res.status);
        continue;
      }
      const data=await res.json();
      const choice=data.choices?.[0];
      if (choice?.message?.refusal || choice?.finish_reason==='content_filter') throw Error('Provider declined the request.');
      if (typeof choice?.message?.content!=='string') throw Error('Expected a text answer.');
      return {source,model,text:choice.message.content,attempts};
    }
    throw Error('No model answered: '+attempts.join(', '));
  };
}
