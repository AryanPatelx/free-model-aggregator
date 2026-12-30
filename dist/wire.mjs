import { isRecord } from './record.mjs';
const FIXED_OPENAI_CREATED = 1767225600;
const FIXED_ANTHROPIC_CREATED_AT = '2026-01-01T00:00:00Z';
function normalizeStopSequences(stop) {
    if (typeof stop === 'string') return stop.length > 0 ? [
        stop
    ] : [];
    if (Array.isArray(stop)) return stop.filter((s)=>typeof s === 'string' && s.length > 0);
    return [];
}
export function openAIModelList(models) {
    return {
        object: 'list',
        data: models.map((m)=>({
                id: m.id,
                object: 'model',
                created: FIXED_OPENAI_CREATED,
                owned_by: m.provider
            }))
    };
}
export function anthropicModelList(models) {
    return {
        data: models.map((m)=>({
                type: 'model',
                id: m.id,
                display_name: m.display_name,
                created_at: FIXED_ANTHROPIC_CREATED_AT
            })),
        has_more: false
    };
}
export function anthropicError(type, message) {
    return {
        type: 'error',
        error: {
            type,
            message
        }
    };
}
export function openAIError(message, type, code) {
    return {
        error: {
            message,
            type,
            code
        }
    };
}
function textOf(content) {
    if (typeof content === 'string') return content;
    if (!Array.isArray(content)) return '';
    return content.flatMap((b)=>isRecord(b) && b.type === 'text' && typeof b.text === 'string' ? [
            b.text
        ] : []).join('\n');
}
function partOf(block) {
    if (block.type === 'text' && typeof block.text === 'string') return {
        type: 'text',
        text: block.text
    };
    if (block.type === 'image' && isRecord(block.source)) {
        const source = block.source;
        if (source.type === 'base64' && typeof source.data === 'string') {
            const media = typeof source.media_type === 'string' ? source.media_type : 'image/png';
            return {
                type: 'image_url',
                image_url: {
                    url: `data:${media};base64,${source.data}`
                }
            };
        }
        if (source.type === 'url' && typeof source.url === 'string') return {
            type: 'image_url',
            image_url: {
                url: source.url
            }
        };
    }
    return null;
}
function toolResultText(content) {
    if (typeof content === 'string') return content;
    if (Array.isArray(content)) {
        if (content.some((block)=>isRecord(block) && block.type === 'image')) {
            throw new Error('Cannot convert tool_result with an image: Chat Completions tool messages only support text.');
        }
        const text = textOf(content);
        return text !== '' ? text : JSON.stringify(content);
    }
    return content === undefined ? '' : JSON.stringify(content);
}
function argumentsOf(value) {
    if (isRecord(value)) return value;
    if (typeof value === 'string' && value.trim() !== '') {
        try {
            const parsed = JSON.parse(value);
            if (isRecord(parsed)) return parsed;
        } catch  {}
    }
    return {};
}
export function stopReasonOf(finish) {
    if (finish === 'length') return 'max_tokens';
    if (finish === 'tool_calls' || finish === 'function_call') return 'tool_use';
    if (finish === 'content_filter') return 'refusal';
    return 'end_turn';
}
export function finishReasonOf(stop) {
    if (stop === 'max_tokens') return 'length';
    if (stop === 'tool_use') return 'tool_calls';
    if (stop === 'refusal') return 'content_filter';
    return 'stop';
}
export function anthropicToOpenAI(body, model) {
    const messages = [];
    const system = textOf(body.system);
    if (system !== '') messages.push({
        role: 'system',
        content: system
    });
    const source = Array.isArray(body.messages) ? body.messages : [];
    for (const raw of source){
        if (!isRecord(raw)) continue;
        const assistant = raw.role === 'assistant';
        const content = raw.content;
        if (typeof content === 'string') {
            messages.push({
                role: assistant ? 'assistant' : 'user',
                content
            });
            continue;
        }
        if (!Array.isArray(content)) continue;
        if (assistant) {
            const toolCalls = [];
            for (const block of content){
                if (!isRecord(block) || block.type !== 'tool_use') continue;
                toolCalls.push({
                    id: typeof block.id === 'string' ? block.id : '',
                    type: 'function',
                    function: {
                        name: typeof block.name === 'string' ? block.name : '',
                        arguments: JSON.stringify(isRecord(block.input) ? block.input : {})
                    }
                });
            }
            const text = textOf(content);
            messages.push({
                role: 'assistant',
                content: text !== '' ? text : null,
                ...toolCalls.length > 0 ? {
                    tool_calls: toolCalls
                } : {}
            });
            continue;
        }
        const parts = [];
        for (const block of content){
            if (!isRecord(block)) continue;
            if (block.type === 'tool_result') {
                messages.push({
                    role: 'tool',
                    tool_call_id: typeof block.tool_use_id === 'string' ? block.tool_use_id : '',
                    content: toolResultText(block.content)
                });
                continue;
            }
            const part = partOf(block);
            if (part !== null) parts.push(part);
        }
        if (parts.length > 0) messages.push({
            role: 'user',
            content: parts
        });
    }
    const out = {
        model,
        messages
    };
    if (typeof body.max_tokens === 'number') out.max_tokens = body.max_tokens;
    if (typeof body.temperature === 'number' && Number.isFinite(body.temperature)) out.temperature = body.temperature;
    if (typeof body.top_p === 'number' && Number.isFinite(body.top_p)) out.top_p = body.top_p;
    const stopSequences = Array.isArray(body.stop_sequences) ? normalizeStopSequences(body.stop_sequences) : [];
    if (stopSequences.length > 0) out.stop = stopSequences;
    if (Array.isArray(body.tools)) {
        const tools = body.tools.flatMap((raw)=>{
            if (!isRecord(raw) || typeof raw.name !== 'string') return [];
            return [
                {
                    type: 'function',
                    function: {
                        name: raw.name,
                        description: typeof raw.description === 'string' ? raw.description : '',
                        parameters: isRecord(raw.input_schema) ? raw.input_schema : {
                            type: 'object',
                            properties: {}
                        }
                    }
                }
            ];
        });
        if (tools.length > 0) out.tools = tools;
    }
    const choice = body.tool_choice;
    if (isRecord(choice)) {
        if (choice.type === 'auto') out.tool_choice = 'auto';
        else if (choice.type === 'none') out.tool_choice = 'none';
        else if (choice.type === 'any') out.tool_choice = 'required';
        else if (choice.type === 'tool' && typeof choice.name === 'string') out.tool_choice = {
            type: 'function',
            function: {
                name: choice.name
            }
        };
        if (choice.disable_parallel_tool_use === true && choice.type !== 'none') out.parallel_tool_calls = false;
    }
    if (body.stream === true) {
        out.stream = true;
        out.stream_options = {
            include_usage: true
        };
    }
    return out;
}
function numberOrZero(value) {
    return typeof value === 'number' && Number.isFinite(value) ? value : 0;
}
export function openAIToAnthropic(body, model) {
    const choices = Array.isArray(body.choices) ? body.choices : [];
    const choice = isRecord(choices[0]) ? choices[0] : {};
    const message = isRecord(choice.message) ? choice.message : {};
    const content = [];
    const text = typeof message.content === 'string' ? message.content : textOf(message.content);
    if (text !== '') content.push({
        type: 'text',
        text
    });
    const refusal = typeof message.refusal === 'string' && message.refusal.trim() !== '' ? message.refusal : null;
    if (refusal !== null && refusal !== text) content.push({
        type: 'text',
        text: refusal
    });
    const calls = Array.isArray(message.tool_calls) ? message.tool_calls : [];
    for (const call of calls){
        if (!isRecord(call) || !isRecord(call.function)) continue;
        content.push({
            type: 'tool_use',
            id: typeof call.id === 'string' && call.id.trim().length > 0 ? call.id : 'toolu_unknown',
            name: typeof call.function.name === 'string' ? call.function.name : '',
            input: argumentsOf(call.function.arguments)
        });
    }
    if (content.length === 0) content.push({
        type: 'text',
        text: ''
    });
    const usage = isRecord(body.usage) ? body.usage : {};
    return {
        id: `msg_${typeof body.id === 'string' ? body.id : 'aggregate'}`,
        type: 'message',
        role: 'assistant',
        model,
        content,
        stop_reason: refusal !== null ? 'refusal' : stopReasonOf(choice.finish_reason),
        stop_sequence: null,
        usage: {
            input_tokens: numberOrZero(usage.prompt_tokens),
            output_tokens: numberOrZero(usage.completion_tokens)
        }
    };
}
function imageUrlOf(value) {
    const url = isRecord(value) ? value.url : value;
    return typeof url === 'string' ? url : '';
}
export function openAIToAnthropicRequest(body, model) {
    const systemParts = [];
    const messages = [];
    const source = Array.isArray(body.messages) ? body.messages : [];
    for (const raw of source){
        if (!isRecord(raw)) continue;
        const role = raw.role === 'assistant' ? 'assistant' : raw.role === 'tool' ? 'tool' : raw.role === 'system' || raw.role === 'developer' ? 'system' : 'user';
        const content = raw.content;
        const text = typeof content === 'string' ? content : textOf(content);
        if (role === 'system') {
            if (text !== '') systemParts.push(text);
            continue;
        }
        if (role === 'tool') {
            messages.push({
                role: 'user',
                content: [
                    {
                        type: 'tool_result',
                        tool_use_id: typeof raw.tool_call_id === 'string' ? raw.tool_call_id : 'toolu_unknown',
                        content: text
                    }
                ]
            });
            continue;
        }
        if (role === 'assistant' && Array.isArray(raw.tool_calls) && raw.tool_calls.length > 0) {
            const blocks = [];
            if (text !== '') blocks.push({
                type: 'text',
                text
            });
            for (const call of raw.tool_calls){
                if (!isRecord(call) || !isRecord(call.function)) continue;
                blocks.push({
                    type: 'tool_use',
                    id: typeof call.id === 'string' && call.id.trim().length > 0 ? call.id : 'toolu_unknown',
                    name: typeof call.function.name === 'string' ? call.function.name : '',
                    input: argumentsOf(call.function.arguments)
                });
            }
            messages.push({
                role: 'assistant',
                content: blocks
            });
            continue;
        }
        if (Array.isArray(content)) {
            const blocks = [];
            for (const part of content){
                if (!isRecord(part)) continue;
                if (part.type === 'text' && typeof part.text === 'string') {
                    blocks.push({
                        type: 'text',
                        text: part.text
                    });
                    continue;
                }
                if (part.type === 'image_url') {
                    const url = imageUrlOf(part.image_url);
                    const data = url.match(/^data:([^;]+);base64,(.+)$/i);
                    if (data !== null) {
                        blocks.push({
                            type: 'image',
                            source: {
                                type: 'base64',
                                media_type: data[1],
                                data: data[2]
                            }
                        });
                    } else if (url !== '') {
                        blocks.push({
                            type: 'image',
                            source: {
                                type: 'url',
                                url
                            }
                        });
                    }
                }
            }
            if (blocks.length > 0) messages.push({
                role,
                content: blocks
            });
            continue;
        }
        messages.push({
            role,
            content: text
        });
    }
    const out = {
        model,
        max_tokens: typeof body.max_tokens === 'number' && Number.isFinite(body.max_tokens) ? body.max_tokens : 8192,
        messages
    };
    if (systemParts.length > 0) out.system = systemParts.join('\n');
    if (typeof body.temperature === 'number' && Number.isFinite(body.temperature)) out.temperature = body.temperature;
    if (typeof body.top_p === 'number' && Number.isFinite(body.top_p)) out.top_p = body.top_p;
    const stopSequences = normalizeStopSequences(body.stop);
    if (stopSequences.length > 0) out.stop_sequences = stopSequences;
    if (Array.isArray(body.tools)) {
        const tools = body.tools.flatMap((raw)=>{
            if (!isRecord(raw) || !isRecord(raw.function) || typeof raw.function.name !== 'string') return [];
            return [
                {
                    name: raw.function.name,
                    description: typeof raw.function.description === 'string' ? raw.function.description : '',
                    input_schema: isRecord(raw.function.parameters) ? raw.function.parameters : {
                        type: 'object',
                        properties: {}
                    }
                }
            ];
        });
        if (tools.length > 0) out.tools = tools;
    }
    const choice = body.tool_choice;
    const disableParallel = body.parallel_tool_calls === false;
    if (choice === 'required') out.tool_choice = disableParallel ? {
        type: 'any',
        disable_parallel_tool_use: true
    } : {
        type: 'any'
    };
    else if (choice === 'none') out.tool_choice = {
        type: 'none'
    };
    else if (isRecord(choice) && choice.type === 'function' && typeof choice.function?.name === 'string') {
        out.tool_choice = disableParallel ? {
            type: 'tool',
            name: choice.function.name,
            disable_parallel_tool_use: true
        } : {
            type: 'tool',
            name: choice.function.name
        };
    } else if (choice === 'auto' && disableParallel) {
        out.tool_choice = {
            type: 'auto',
            disable_parallel_tool_use: true
        };
    } else if (choice === undefined && disableParallel && Array.isArray(out.tools) && out.tools.length > 0) {
        out.tool_choice = {
            type: 'auto',
            disable_parallel_tool_use: true
        };
    }
    if (body.stream === true) out.stream = true;
    return out;
}
function anthropicUsage(usage) {
    const prompt_tokens = numberOrZero(usage.input_tokens) + numberOrZero(usage.cache_creation_input_tokens) + numberOrZero(usage.cache_read_input_tokens);
    const completion_tokens = numberOrZero(usage.output_tokens);
    return {
        prompt_tokens,
        completion_tokens,
        total_tokens: prompt_tokens + completion_tokens
    };
}
export function anthropicToOpenAIResponse(body, model) {
    const content = [];
    const calls = [];
    const blocks = Array.isArray(body.content) ? body.content : [];
    let text = '';
    for (const block of blocks){
        if (!isRecord(block)) continue;
        if (block.type === 'text' && typeof block.text === 'string') text += block.text;
        if (block.type === 'tool_use') {
            const id = typeof block.id === 'string' ? block.id : 'toolu_unknown';
            calls.push({
                id,
                type: 'function',
                function: {
                    name: typeof block.name === 'string' ? block.name : '',
                    arguments: JSON.stringify(isRecord(block.input) ? block.input : {})
                }
            });
        }
    }
    if (text !== '') content.push({
        type: 'text',
        text
    });
    if (calls.length > 0) content.push({
        type: 'text',
        text: ''
    });
    const usage = isRecord(body.usage) ? body.usage : {};
    return {
        id: `chatcmpl-${typeof body.id === 'string' ? body.id : 'aggregate'}`,
        object: 'chat.completion',
        created: 1767225600,
        model,
        choices: [
            {
                index: 0,
                message: {
                    role: 'assistant',
                    content: text,
                    ...calls.length > 0 ? {
                        tool_calls: calls
                    } : {}
                },
                finish_reason: finishReasonOf(body.stop_reason)
            }
        ],
        usage: anthropicUsage(usage)
    };
}
function openAIChunk(model, delta, finish, usage) {
    const chunk = {
        id: `chatcmpl_${model}`,
        object: 'chat.completion.chunk',
        created: 1767225600,
        model,
        choices: [
            {
                index: 0,
                delta,
                finish_reason: finish
            }
        ]
    };
    if (usage !== null) chunk.usage = usage;
    return chunk;
}
function sseDecoder() {
    const decoder = new TextDecoder();
    let afterCR = false;
    return (chunk)=>{
        let text = decoder.decode(chunk, {
            stream: chunk !== undefined
        });
        if (!text) return '';
        if (afterCR && text.startsWith('\n')) text = text.slice(1);
        afterCR = text.endsWith('\r');
        return text.replace(/\r\n?/g, '\n');
    };
}
function sseData(frame) {
    const values = [];
    for (const line of frame.split('\n')){
        if (line === 'data') values.push('');
        else if (line.startsWith('data:')) {
            const value = line.slice(5);
            values.push(value.startsWith(' ') ? value.slice(1) : value);
        }
    }
    return values.length ? values.join('\n') : null;
}
export async function* anthropicSSEToOpenAI(upstream, model) {
    const reader = upstream.getReader();
    const decode = sseDecoder();
    let buffer = '';
    const toolIndexes = new Map();
    let nextToolIndex = 0;
    let started = false;
    let usage = {};
    let finish = null;
    let doneSent = false;
    const first = ()=>{
        if (started) return '';
        started = true;
        return sseEvent(null, openAIChunk(model, {
            role: 'assistant',
            content: ''
        }, null, null));
    };
    const finishText = ()=>{
        if (finish === null || doneSent) return '';
        doneSent = true;
        const parts = [];
        parts.push(sseEvent(null, openAIChunk(model, {}, finish, anthropicUsage(usage))));
        parts.push('data: [DONE]\n\n');
        return parts.join('');
    };
    try {
        let eof = false;
        for(;;){
            if (!eof) {
                const { value, done } = await reader.read();
                if (done) {
                    eof = true;
                    buffer += decode();
                    if (buffer.trim() !== '') buffer += '\n\n';
                } else {
                    buffer += decode(value);
                }
            }
            let at = buffer.indexOf('\n\n');
            while(at !== -1){
                const frame = buffer.slice(0, at);
                buffer = buffer.slice(at + 2);
                const payload = sseData(frame);
                let eventName = '';
                for (const line of frame.split('\n')){
                    const trimmed = line.trim();
                    if (trimmed.startsWith('event:')) eventName = trimmed.slice(6).trim();
                }
                if (payload === null || payload === '') {
                    at = buffer.indexOf('\n\n');
                    continue;
                }
                let body;
                try {
                    body = JSON.parse(payload);
                } catch  {
                    at = buffer.indexOf('\n\n');
                    continue;
                }
                if (!isRecord(body)) {
                    at = buffer.indexOf('\n\n');
                    continue;
                }
                if (body.type === 'error' || eventName === 'error') {
                    const error = isRecord(body.error) ? body.error : {};
                    const message = typeof error.message === 'string' && error.message.trim() !== '' ? error.message : 'Anthropic stream failed';
                    const code = typeof error.type === 'string' && error.type.trim() !== '' ? error.type : 'stream_error';
                    yield sseEvent(null, openAIError(message, 'api_error', code));
                    throw new Error(`Anthropic stream error ${code}: ${message}`);
                }
                let out = '';
                const blockIndex = typeof body.index === 'number' ? body.index : undefined;
                if (body.type === 'message_start' && isRecord(body.message) && isRecord(body.message.usage)) {
                    usage = body.message.usage;
                }
                if (body.type === 'content_block_delta' && isRecord(body.delta)) {
                    if (body.delta.type === 'text_delta' && typeof body.delta.text === 'string' && body.delta.text !== '') {
                        out += first() + sseEvent(null, openAIChunk(model, {
                            content: body.delta.text
                        }, null, null));
                    }
                    if (body.delta.type === 'input_json_delta' && typeof body.delta.partial_json === 'string' && body.delta.partial_json !== '') {
                        const index = blockIndex === undefined ? toolIndexes.size === 1 ? toolIndexes.values().next().value : undefined : toolIndexes.get(blockIndex);
                        if (index !== undefined) {
                            out += first() + sseEvent(null, openAIChunk(model, {
                                tool_calls: [
                                    {
                                        index,
                                        function: {
                                            arguments: body.delta.partial_json
                                        }
                                    }
                                ]
                            }, null, null));
                        }
                    }
                }
                if (body.type === 'content_block_start' && isRecord(body.content_block) && body.content_block.type === 'tool_use') {
                    const index = nextToolIndex++;
                    toolIndexes.set(blockIndex, index);
                    out += first() + sseEvent(null, openAIChunk(model, {
                        tool_calls: [
                            {
                                index,
                                id: typeof body.content_block.id === 'string' ? body.content_block.id : `toolu_${index}`,
                                type: 'function',
                                function: {
                                    name: typeof body.content_block.name === 'string' ? body.content_block.name : '',
                                    arguments: ''
                                }
                            }
                        ]
                    }, null, null));
                }
                if (body.type === 'content_block_stop') toolIndexes.delete(blockIndex);
                if (body.type === 'message_delta') {
                    if (isRecord(body.usage)) {
                        for (const key of [
                            'input_tokens',
                            'cache_creation_input_tokens',
                            'cache_read_input_tokens',
                            'output_tokens'
                        ]){
                            if (body.usage[key] != null) usage[key] = body.usage[key];
                        }
                    }
                    if (isRecord(body.delta) && body.delta.stop_reason !== undefined) finish = finishReasonOf(body.delta.stop_reason);
                }
                if (out !== '') yield out;
                at = buffer.indexOf('\n\n');
            }
            if (eof) break;
        }
    } finally{
        reader.releaseLock();
    }
    const tail = finishText();
    if (tail !== '') yield tail;
}
export function responseSchemaOf(body) {
    const format = body.response_format;
    if (!isRecord(format) || format.type !== 'json_schema' || !isRecord(format.json_schema)) return undefined;
    return format.json_schema.schema;
}
export function openAIToGeminiRequest(body, model) {
    const systemParts = [];
    const contents = [];
    const functionNames = new Map();
    const source = Array.isArray(body.messages) ? body.messages : [];
    for (const raw of source){
        if (!isRecord(raw)) continue;
        const role = raw.role === 'assistant' ? 'model' : raw.role === 'tool' ? 'tool' : raw.role === 'system' || raw.role === 'developer' ? 'system' : 'user';
        const parts = [];
        const content = raw.content;
        const text = typeof content === 'string' ? content : textOf(content);
        if (role === 'system') {
            if (text !== '') systemParts.push({
                text
            });
            continue;
        }
        if (role === 'tool') {
            const id = raw.tool_call_id;
            const name = typeof id === 'string' ? functionNames.get(id) ?? id : 'tool';
            parts.push({
                functionResponse: {
                    name,
                    response: {
                        result: text
                    }
                }
            });
            contents.push({
                role: 'user',
                parts
            });
            continue;
        }
        if (role === 'model' && Array.isArray(raw.tool_calls) && raw.tool_calls.length > 0) {
            if (text !== '') parts.push({
                text
            });
            for (const call of raw.tool_calls){
                if (!isRecord(call) || !isRecord(call.function)) continue;
                const name = typeof call.function.name === 'string' ? call.function.name : '';
                if (typeof call.id === 'string' && name) functionNames.set(call.id, name);
                parts.push({
                    functionCall: {
                        name,
                        args: argumentsOf(call.function.arguments)
                    }
                });
            }
            contents.push({
                role: 'model',
                parts
            });
            continue;
        }
        if (Array.isArray(content)) {
            for (const part of content){
                if (!isRecord(part)) continue;
                if (part.type === 'text' && typeof part.text === 'string') parts.push({
                    text: part.text
                });
                if (part.type === 'image_url') {
                    const url = imageUrlOf(part.image_url);
                    const data = url.match(/^data:([^;]+);base64,(.+)$/i);
                    if (data !== null) parts.push({
                        inlineData: {
                            mimeType: data[1],
                            data: data[2]
                        }
                    });
                }
            }
        } else if (text !== '') {
            parts.push({
                text
            });
        }
        if (parts.length > 0) contents.push({
            role,
            parts
        });
    }
    const out = {
        contents
    };
    if (systemParts.length > 0) out.systemInstruction = {
        parts: systemParts
    };
    const generationConfig = {};
    if (typeof body.n === 'number' && Number.isInteger(body.n) && body.n > 0) generationConfig.candidateCount = body.n;
    if (typeof body.max_tokens === 'number') generationConfig.maxOutputTokens = body.max_tokens;
    if (typeof body.temperature === 'number' && Number.isFinite(body.temperature)) generationConfig.temperature = body.temperature;
    if (typeof body.top_p === 'number' && Number.isFinite(body.top_p)) generationConfig.topP = body.top_p;
    if (typeof body.seed === 'number' && Number.isFinite(body.seed)) generationConfig.seed = body.seed;
    if (typeof body.frequency_penalty === 'number' && Number.isFinite(body.frequency_penalty)) generationConfig.frequencyPenalty = body.frequency_penalty;
    if (typeof body.presence_penalty === 'number' && Number.isFinite(body.presence_penalty)) generationConfig.presencePenalty = body.presence_penalty;
    const stopSequences = normalizeStopSequences(body.stop);
    if (stopSequences.length > 0) generationConfig.stopSequences = stopSequences;
    const format = isRecord(body.response_format) ? body.response_format.type : undefined;
    if (format === 'json_object' || format === 'json_schema' || body.json === true) generationConfig.responseMimeType = 'application/json';
    const schema = responseSchemaOf(body);
    if (isRecord(schema)) generationConfig.responseJsonSchema = schema;
    if (Object.keys(generationConfig).length > 0) out.generationConfig = generationConfig;
    if (Array.isArray(body.tools)) {
        const declarations = body.tools.flatMap((raw)=>{
            if (!isRecord(raw) || !isRecord(raw.function) || typeof raw.function.name !== 'string') return [];
            return [
                {
                    name: raw.function.name,
                    description: typeof raw.function.description === 'string' ? raw.function.description : '',
                    parameters: isRecord(raw.function.parameters) ? raw.function.parameters : {
                        type: 'object',
                        properties: {}
                    }
                }
            ];
        });
        if (declarations.length > 0) out.tools = [
            {
                functionDeclarations: declarations
            }
        ];
    }
    const choice = body.tool_choice;
    if (choice === 'none' || choice === 'auto' || choice === 'required') {
        const mode = choice === 'required' ? 'ANY' : choice.toUpperCase();
        out.toolConfig = {
            functionCallingConfig: {
                mode
            }
        };
    } else if (isRecord(choice) && choice.type === 'function' && isRecord(choice.function)) {
        const name = choice.function.name;
        if (typeof name === 'string' && name.trim()) {
            out.toolConfig = {
                functionCallingConfig: {
                    mode: 'ANY',
                    allowedFunctionNames: [
                        name
                    ]
                }
            };
        }
    }
    return out;
}
function geminiPromptBlocked(feedback) {
    const reason = isRecord(feedback) ? feedback.blockReason : undefined;
    return typeof reason === 'string' && reason.trim() !== '' && reason !== 'BLOCK_REASON_UNSPECIFIED';
}
function geminiFinishReasonOf(reason, hasCalls) {
    if (hasCalls && reason === 'STOP') return 'tool_calls';
    if (reason === 'MAX_TOKENS') return 'length';
    if (reason === 'SAFETY' || reason === 'RECITATION' || reason === 'BLOCKLIST' || reason === 'PROHIBITED_CONTENT') return 'content_filter';
    return 'stop';
}
function geminiUsage(metadata) {
    const prompt_tokens = numberOrZero(metadata.promptTokenCount);
    const completion_tokens = numberOrZero(metadata.candidatesTokenCount);
    const total = metadata.totalTokenCount;
    const total_tokens = typeof total === 'number' && Number.isFinite(total) ? total : prompt_tokens + completion_tokens + numberOrZero(metadata.toolUsePromptTokenCount) + numberOrZero(metadata.thoughtsTokenCount);
    return {
        prompt_tokens,
        completion_tokens,
        total_tokens
    };
}
function geminiCandidateChoice(candidate, index, blocked = false) {
    const geminiContent = isRecord(candidate.content) ? candidate.content : {};
    const parts = Array.isArray(geminiContent.parts) ? geminiContent.parts : [];
    let text = '';
    const calls = [];
    const usedIds = new Set();
    let callIndex = 0;
    for (const part of parts){
        if (!isRecord(part)) continue;
        if (part.thought !== true && typeof part.text === 'string') text += part.text;
        if (isRecord(part.functionCall)) {
            const supplied = typeof part.functionCall.id === 'string' && part.functionCall.id.trim() !== '' ? part.functionCall.id.trim() : null;
            let id = supplied;
            if (id === null || usedIds.has(id)) {
                while(usedIds.has(`call_${callIndex}`))callIndex += 1;
                id = `call_${callIndex}`;
                callIndex += 1;
            }
            usedIds.add(id);
            calls.push({
                id,
                type: 'function',
                function: {
                    name: typeof part.functionCall.name === 'string' ? part.functionCall.name : '',
                    arguments: JSON.stringify(isRecord(part.functionCall.args) ? part.functionCall.args : {})
                }
            });
        }
    }
    if (calls.length > 0) text = text === '' ? '' : text;
    const message = {
        role: 'assistant',
        content: text,
        ...calls.length > 0 ? {
            tool_calls: calls
        } : {}
    };
    if (calls.length > 0 && text === '') message.content = null;
    const finish = blocked ? 'content_filter' : geminiFinishReasonOf(candidate.finishReason, calls.length > 0);
    return {
        index,
        message,
        finish_reason: finish
    };
}
function candidateIndexOf(candidate) {
    const index = isRecord(candidate) ? candidate.index : undefined;
    return typeof index === 'number' && Number.isSafeInteger(index) && index >= 0 ? index : null;
}
export function geminiToOpenAIResponse(body, model) {
    const candidates = Array.isArray(body.candidates) ? body.candidates : [];
    const reserved = new Set(candidates.map(candidateIndexOf).filter((index)=>index !== null));
    const used = new Set();
    const choices = candidates.map((raw, position)=>{
        let index = candidateIndexOf(raw);
        if (index === null || used.has(index)) {
            index = position;
            while(reserved.has(index) || used.has(index))index += 1;
        }
        used.add(index);
        return geminiCandidateChoice(isRecord(raw) ? raw : {}, index);
    });
    if (choices.length === 0) choices.push(geminiCandidateChoice({}, 0, geminiPromptBlocked(body.promptFeedback)));
    const usage = isRecord(body.usageMetadata) ? body.usageMetadata : {};
    return {
        id: `chatcmpl-${typeof body.responseId === 'string' ? body.responseId : 'gemini'}`,
        object: 'chat.completion',
        created: 1767225600,
        model,
        choices,
        usage: geminiUsage(usage)
    };
}
export async function* geminiSSEToOpenAI(upstream, model) {
    const reader = upstream.getReader();
    const decode = sseDecoder();
    let buffer = '';
    let started = false;
    let callIndex = 0;
    let fallbackIndex = 0;
    const usedIds = new Set();
    let blocked = false;
    let finishReason;
    let finishIndex = 0;
    const callers = new Set();
    let usage = null;
    const first = ()=>{
        if (started) return '';
        started = true;
        return sseEvent(null, openAIChunk(model, {
            role: 'assistant',
            content: ''
        }, null, null));
    };
    const finishText = ()=>{
        const finish = blocked ? 'content_filter' : geminiFinishReasonOf(finishReason, callers.has(finishIndex));
        return sseEvent(null, openAIChunk(model, {}, finish, usage && geminiUsage(usage))) + 'data: [DONE]\n\n';
    };
    try {
        let eof = false;
        for(;;){
            if (!eof) {
                const { value, done } = await reader.read();
                if (done) {
                    eof = true;
                    buffer += decode();
                    if (buffer.trim() !== '') buffer += '\n\n';
                } else {
                    buffer += decode(value);
                }
            }
            let at = buffer.indexOf('\n\n');
            while(at !== -1){
                const frame = buffer.slice(0, at);
                buffer = buffer.slice(at + 2);
                const payload = sseData(frame);
                if (payload === null || payload === '') {
                    at = buffer.indexOf('\n\n');
                    continue;
                }
                let body;
                try {
                    body = JSON.parse(payload);
                } catch  {
                    at = buffer.indexOf('\n\n');
                    continue;
                }
                if (!isRecord(body)) {
                    at = buffer.indexOf('\n\n');
                    continue;
                }
                if (isRecord(body.error)) {
                    const message = typeof body.error.message === 'string' && body.error.message !== '' ? body.error.message : 'Gemini stream failed';
                    const code = typeof body.error.code === 'number' ? String(body.error.code) : typeof body.error.status === 'string' && body.error.status !== '' ? body.error.status : 'stream_error';
                    yield sseEvent(null, openAIError(message, 'api_error', code));
                    throw new Error(`Gemini stream error ${code}: ${message}`);
                }
                let out = '';
                const candidates = Array.isArray(body.candidates) ? body.candidates : [];
                const candidate = isRecord(candidates[0]) ? candidates[0] : {};
                const candidateIndex = numberOrZero(candidate.index);
                const geminiContent = isRecord(candidate.content) ? candidate.content : {};
                const parts = Array.isArray(geminiContent.parts) ? geminiContent.parts : [];
                if (candidates.length === 0 && geminiPromptBlocked(body.promptFeedback)) blocked = true;
                else if (candidate.finishReason !== undefined) {
                    blocked = false;
                    finishReason = candidate.finishReason;
                    finishIndex = candidateIndex;
                }
                for (const part of parts){
                    if (!isRecord(part)) continue;
                    if (part.thought !== true && typeof part.text === 'string' && part.text !== '') {
                        out += first() + sseEvent(null, openAIChunk(model, {
                            content: part.text
                        }, null, null));
                    }
                    if (isRecord(part.functionCall)) {
                        const supplied = typeof part.functionCall.id === 'string' && part.functionCall.id.trim() !== '' ? part.functionCall.id.trim() : null;
                        let id = supplied;
                        if (id === null || usedIds.has(id)) {
                            while(usedIds.has(`call_${fallbackIndex}`))fallbackIndex += 1;
                            id = `call_${fallbackIndex}`;
                            fallbackIndex += 1;
                        }
                        usedIds.add(id);
                        out += first() + sseEvent(null, openAIChunk(model, {
                            tool_calls: [
                                {
                                    index: callIndex,
                                    id,
                                    type: 'function',
                                    function: {
                                        name: typeof part.functionCall.name === 'string' ? part.functionCall.name : '',
                                        arguments: JSON.stringify(isRecord(part.functionCall.args) ? part.functionCall.args : {})
                                    }
                                }
                            ]
                        }, null, null));
                        callIndex += 1;
                        callers.add(candidateIndex);
                    }
                }
                if (isRecord(body.usageMetadata)) {
                    usage ??= {};
                    for (const key of [
                        'promptTokenCount',
                        'candidatesTokenCount',
                        'thoughtsTokenCount',
                        'toolUsePromptTokenCount'
                    ]){
                        const count = body.usageMetadata[key];
                        if (typeof count !== 'number' || !Number.isFinite(count) || count === numberOrZero(usage[key])) continue;
                        usage[key] = count;
                        delete usage.totalTokenCount;
                    }
                    const total = body.usageMetadata.totalTokenCount;
                    if (typeof total === 'number' && Number.isFinite(total)) usage.totalTokenCount = total;
                }
                if (out !== '') yield out;
                at = buffer.indexOf('\n\n');
            }
            if (eof) break;
        }
    } finally{
        reader.releaseLock();
    }
    yield finishText();
}
export function sseEvent(event, data) {
    return `${event === null ? '' : `event: ${event}\n`}data: ${JSON.stringify(data)}\n\n`;
}
export async function* anthropicEventsFromOpenAI(upstream, model) {
    const reader = upstream.getReader();
    const decode = sseDecoder();
    let buffer = '';
    let started = false;
    let finished = false;
    let pendingStop = null;
    let textIndex = -1;
    let nextIndex = 0;
    const toolIndexes = new Map();
    let inputTokens = 0;
    let outputTokens = 0;
    const startEvents = ()=>{
        if (started) return [];
        started = true;
        return [
            sseEvent('message_start', {
                type: 'message_start',
                message: {
                    id: 'msg_stream',
                    type: 'message',
                    role: 'assistant',
                    model,
                    content: [],
                    stop_reason: null,
                    stop_sequence: null,
                    usage: {
                        input_tokens: inputTokens,
                        output_tokens: 0
                    }
                }
            })
        ];
    };
    const closeEvents = ()=>{
        const out = [];
        if (textIndex !== -1) {
            out.push(sseEvent('content_block_stop', {
                type: 'content_block_stop',
                index: textIndex
            }));
            textIndex = -1;
        }
        for (const index of [
            ...toolIndexes.values()
        ].sort((a, b)=>a - b))out.push(sseEvent('content_block_stop', {
            type: 'content_block_stop',
            index
        }));
        toolIndexes.clear();
        return out;
    };
    const finishEvents = (stopReason)=>{
        if (finished) return [];
        finished = true;
        return [
            ...closeEvents(),
            sseEvent('message_delta', {
                type: 'message_delta',
                delta: {
                    stop_reason: stopReason,
                    stop_sequence: null
                },
                usage: {
                    input_tokens: inputTokens,
                    output_tokens: outputTokens
                }
            }),
            sseEvent('message_stop', {
                type: 'message_stop'
            })
        ];
    };
    const eventsOfFrame = (frame)=>{
        const out = [];
        const payload = sseData(frame);
        if (payload === null || payload === '') return out;
        if (payload.trim() === '[DONE]') {
            out.push(...startEvents(), ...finishEvents(pendingStop ?? 'end_turn'));
            return out;
        }
        let chunk;
        try {
            chunk = JSON.parse(payload);
        } catch  {
            return out;
        }
        if (!isRecord(chunk)) return out;
        if (isRecord(chunk.usage)) {
            inputTokens = numberOrZero(chunk.usage.prompt_tokens);
            outputTokens = numberOrZero(chunk.usage.completion_tokens);
        }
        const choices = Array.isArray(chunk.choices) ? chunk.choices : [];
        const choice = isRecord(choices[0]) ? choices[0] : null;
        if (choice === null) return out;
        const delta = isRecord(choice.delta) ? choice.delta : {};
        out.push(...startEvents());
        if (typeof delta.content === 'string' && delta.content !== '') {
            if (textIndex === -1) {
                textIndex = nextIndex;
                nextIndex += 1;
                out.push(sseEvent('content_block_start', {
                    type: 'content_block_start',
                    index: textIndex,
                    content_block: {
                        type: 'text',
                        text: ''
                    }
                }));
            }
            out.push(sseEvent('content_block_delta', {
                type: 'content_block_delta',
                index: textIndex,
                delta: {
                    type: 'text_delta',
                    text: delta.content
                }
            }));
        }
        const calls = Array.isArray(delta.tool_calls) ? delta.tool_calls : [];
        for (const call of calls){
            if (!isRecord(call)) continue;
            const upstreamIndex = typeof call.index === 'number' ? call.index : toolIndexes.size;
            let index = toolIndexes.get(upstreamIndex);
            if (index === undefined) {
                if (textIndex !== -1) {
                    out.push(sseEvent('content_block_stop', {
                        type: 'content_block_stop',
                        index: textIndex
                    }));
                    textIndex = -1;
                }
                index = nextIndex;
                nextIndex += 1;
                toolIndexes.set(upstreamIndex, index);
                const fn = isRecord(call.function) ? call.function : {};
                out.push(sseEvent('content_block_start', {
                    type: 'content_block_start',
                    index,
                    content_block: {
                        type: 'tool_use',
                        id: typeof call.id === 'string' && call.id !== '' ? call.id : `toolu_${index}`,
                        name: typeof fn.name === 'string' ? fn.name : '',
                        input: {}
                    }
                }));
            }
            const fn = isRecord(call.function) ? call.function : {};
            if (typeof fn.arguments === 'string' && fn.arguments !== '') {
                out.push(sseEvent('content_block_delta', {
                    type: 'content_block_delta',
                    index,
                    delta: {
                        type: 'input_json_delta',
                        partial_json: fn.arguments
                    }
                }));
            }
        }
        if (choice.finish_reason !== null && choice.finish_reason !== undefined) pendingStop = stopReasonOf(choice.finish_reason);
        return out;
    };
    try {
        for(;;){
            const { value, done } = await reader.read();
            if (done) break;
            buffer += decode(value);
            let at = buffer.indexOf('\n\n');
            while(at !== -1){
                const frame = buffer.slice(0, at);
                buffer = buffer.slice(at + 2);
                for (const event of eventsOfFrame(frame))yield event;
                if (finished) return;
                at = buffer.indexOf('\n\n');
            }
        }
        buffer += decode();
        if (buffer.trim() !== '') {
            for (const event of eventsOfFrame(buffer))yield event;
            if (finished) return;
        }
    } finally{
        reader.releaseLock();
    }
    if (!finished) {
        for (const event of startEvents())yield event;
        for (const event of finishEvents(pendingStop ?? 'end_turn'))yield event;
    }
}
export function sseTextStream(events) {
    const encoder = new TextEncoder();
    let closed = false;
    const release = async ()=>{
        if (closed) return;
        closed = true;
        await events.return(undefined);
    };
    return new ReadableStream({
        async pull (controller) {
            if (closed) return;
            const { value, done } = await events.next();
            if (done) {
                closed = true;
                controller.close();
            } else if (!closed) {
                controller.enqueue(encoder.encode(value));
            }
        },
        async cancel () {
            await release();
        }
    });
}
