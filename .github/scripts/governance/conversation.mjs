import { canonical, digest, historyDigest, record } from './artifacts.mjs';

export const MAX_RESPONSE_BYTES = 16 * 1024 * 1024;

export const MAX_STEPS = 256;

export class CarryRefused extends Error {}

export function boundedSteps(steps, name) {
  if (!Number.isSafeInteger(steps) || steps < 1 || steps > MAX_STEPS) throw new Error(`${name} is not a step limit from 1 to ${MAX_STEPS}`);
  return steps;
}

export function reminderText(body) {
  const lines = JSON.parse(body.toString('utf8'))?.text_lines;
  if (!Array.isArray(lines) || !lines.length || lines.some((line) => typeof line !== 'string')) {
    throw new Error("opencode's step-limit reminder is malformed");
  }
  return lines.join('\n');
}

const MAX_BLOCKS = 1024;
const MAX_EVENTS = 65_536;
const MAX_TOOL_USES = 1024;
const MAX_MESSAGES = 512;

export const MAX_CARRIED_TURNS = MAX_MESSAGES - 2;
export const OUTPUT_LIMIT_CONTINUATION = 'Your last response hit the output token limit (stop reason: length). Do not apologize, recap, or repeat yourself. Break the remaining work into smaller pieces.';
const MAX_OUTPUT_LIMIT_CONTINUATIONS = 2;
const TERMINAL_REASONS = new Set(['end_turn', 'max_tokens', 'model_context_window_exceeded', 'refusal', 'stop_sequence']);
const CACHE_BOUNDARY = 'the request moved the provider cache boundary';
const OUTPUT_LIMIT_TURN = canonical({ role: 'user', content: [{ type: 'text', text: OUTPUT_LIMIT_CONTINUATION }] });

function shape(value, required, optional, name) {
  const object = record(value, name);
  const missing = required.filter((key) => !Object.hasOwn(object, key));
  const unexpected = Object.keys(object).filter((key) => !required.includes(key) && !optional.includes(key));
  if (missing.length || unexpected.length) {
    const missed = missing.length ? `it names none of ${missing.join(', ')}` : '';
    const added = unexpected.length ? `${missed ? 'it also names' : 'it names'} ${unexpected.join(', ')}` : '';
    throw new Error(`${name} has an unsupported shape: ${[missed, added].filter(Boolean).join(', and ')}`);
  }
  return object;
}

function text(value, name, maximum = MAX_RESPONSE_BYTES) {
  if (typeof value !== 'string' || value.length > maximum || /[\0\r]/.test(value)) throw new Error(`${name} is invalid`);
  return value;
}

function identifier(value, name) {
  const result = text(value, name, 256);
  if (!result || result.includes('\n')) throw new Error(`${name} is invalid`);
  return result;
}

function openBlock(open, event) {
  const block = Number.isSafeInteger(event.index) ? open.get(event.index) : undefined;
  if (block) return block;
  const named = Number.isSafeInteger(event.index) ? `block ${event.index}` : 'no block';
  const held = open.size ? `the open ${open.size === 1 ? 'block is' : 'blocks are'} ${[...open.keys()].join(', ')}` : 'no block is open';
  throw new Error(`a ${event.type} names ${named}, and ${held}`);
}

function nextIndex(event, after) {
  if (!Number.isSafeInteger(event.index) || event.index <= after) {
    throw new Error(`content block starts at index ${JSON.stringify(event.index)} after block ${after}, indices must increase`);
  }
  return event.index;
}

export function streamFrame(lines) {
  let name = '';
  const data = [];
  for (const line of lines) {
    if (!line || line.startsWith(':')) continue;
    const at = line.indexOf(':');
    const field = at < 0 ? line : line.slice(0, at);
    const value = at < 0 ? '' : line.slice(line[at + 1] === ' ' ? at + 2 : at + 1);
    if (field === 'event') name = value;
    else if (field === 'data') data.push(value);
  }
  return data.length ? { name: name || 'message', data: data.join('\n') } : null;
}

function utf8(bytes, cut) {
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(bytes, { stream: cut });
  } catch {
    return null;
  }
}

const withLineFeeds = (said) => (said.includes('\r') ? said.replace(/\r\n?/g, '\n') : said);

function frames(bytes) {
  if (!bytes.length || bytes.length > MAX_RESPONSE_BYTES) throw new IncompleteAnswer('the response is empty or oversized');
  let decoded;
  try {
    decoded = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  } catch (error) {
    if (utf8(bytes, true) === null) throw new Error('the response is not UTF-8', { cause: error });
    throw new IncompleteAnswer('the response stream is incomplete', { cause: error });
  }
  const normalized = withLineFeeds(decoded);
  if (!normalized.endsWith('\n\n')) throw new IncompleteAnswer('the response stream is incomplete');
  const events = [];
  let lines = [];
  for (const line of normalized.split('\n')) {
    if (line) {
      lines.push(line);
      continue;
    }
    const frame = streamFrame(lines);
    lines = [];
    if (!frame) continue;
    if (events.length === MAX_EVENTS) throw new Error('the response has an invalid event count');
    const name = identifier(frame.name, 'the response event name');
    const event = record(JSON.parse(frame.data), 'the response event');
    if (event.type !== name) throw new Error('the response event name does not match its data');
    events.push(event);
  }
  if (!events.length) throw new Error('the response has an invalid event count');
  return events;
}

const MERGED_DELTAS = Object.freeze({ text_delta: 'text', thinking_delta: 'thinking', input_json_delta: 'partial_json' });

function mergedField(event) {
  if (event.type !== 'content_block_delta' || Object.keys(event).length !== 3 || typeof event.delta?.type !== 'string' || !Object.hasOwn(MERGED_DELTAS, event.delta.type)) return '';
  const field = MERGED_DELTAS[event.delta.type];
  return Object.keys(event.delta).length === 2 && typeof event.delta[field] === 'string' ? field : '';
}

export function coalesced(bytes) {
  const kept = [];
  const held = new Map();
  const stopped = new Set();
  for (const event of frames(bytes)) {
    if (event.type === 'ping') continue;
    if (event.type === 'content_block_stop') {
      held.delete(event.index);
      stopped.add(event.index);
    }
    const field = stopped.has(event.index) ? '' : mergedField(event);
    const run = held.get(event.index);
    if (field && run?.delta.type === event.delta.type) {
      run.delta[field] += event.delta[field];
      continue;
    }
    if (field) held.set(event.index, event);
    else if (event.type === 'content_block_delta') held.delete(event.index);
    kept.push(event);
  }
  return new TextEncoder().encode(kept.map((event) => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join(''));
}

function messageStart(event, model) {
  shape(event, ['type', 'message'], [], 'message_start');
  const message = shape(
    event.message,
    ['id', 'type', 'role', 'content', 'model', 'stop_reason', 'stop_sequence'],
    ['container', 'stop_details', 'usage'],
    'message_start message',
  );
  identifier(message.id, 'the response message id');
  if (
    message.type !== 'message' ||
    message.role !== 'assistant' ||
    message.model !== model ||
    !Array.isArray(message.content) ||
    message.content.length !== 0 ||
    message.stop_reason !== null ||
    message.stop_sequence !== null ||
    (message.container ?? null) !== null ||
    (message.stop_details ?? null) !== null
  ) {
    throw new Error('message_start does not answer the governed request');
  }
}

function startBlock(event, tools, strays) {
  shape(event, ['type', 'index', 'content_block'], [], 'content_block_start');
  const block = record(event.content_block, 'the content block');
  if (block.type === 'text') {
    shape(block, ['type', 'text'], ['citations'], 'the text block');
    if ((block.citations ?? null) !== null && (!Array.isArray(block.citations) || block.citations.length !== 0)) {
      throw new Error('the text block carries citations');
    }
    return { type: 'text', text: text(block.text, 'the text block') };
  }
  if (block.type === 'thinking') {
    shape(block, ['type', 'thinking'], ['signature'], 'the thinking block');
    return { type: 'thinking', thinking: text(block.thinking, 'the thinking block'), signature: text(block.signature === undefined ? '' : block.signature, 'the thinking signature', 65_536), signed: false, keyed: block.signature !== undefined };
  }
  if (block.type === 'tool_use') {
    shape(block, ['type', 'id', 'name', 'input'], ['caller', 'toolset_name'], 'the tool_use block');
    const name = identifier(block.name, 'the tool_use name');
    const caller = block.caller === undefined ? undefined : shape(block.caller, ['type'], [], 'the tool_use caller');
    const input = record(block.input, 'the tool_use input');
    const at = JSON.stringify(event.index);
    if (!tools.includes(name)) strays.push(`the tool_use block ${at} names ${JSON.stringify(name)}, outside the governed tools`);
    if ((caller !== undefined && caller.type !== 'direct') || (block.toolset_name ?? null) !== null) {
      throw new Error(`the tool_use block ${at} calls ${JSON.stringify(name)} through a caller or toolset no governed tool has`);
    }
    const named = Object.keys(input).length ? input : null;
    return { type: 'tool_use', id: identifier(block.id, 'the tool_use id'), name, partial: '', named, ...(caller === undefined ? {} : { caller: { type: 'direct' } }) };
  }
  throw new Error(`content block ${String(block.type)} is unsupported`);
}

function appendDelta(event, open, stopped) {
  shape(event, ['type', 'index', 'delta'], [], 'content_block_delta');
  const delta = record(event.delta, 'the content block delta');
  if (stopped.has(event.index)) return;
  const block = openBlock(open, event);
  if (block.type === 'text') {
    shape(delta, ['type', 'text'], [], 'the text delta');
    if (delta.type !== 'text_delta') throw new Error('the text block received another delta');
    block.text += text(delta.text, 'the text delta');
    return;
  }
  if (block.type === 'thinking') {
    if (delta.type === 'thinking_delta') {
      shape(delta, ['type', 'thinking'], [], 'the thinking delta');
      if (block.signed) throw new Error('thinking arrived after its signature');
      block.thinking += text(delta.thinking, 'the thinking delta');
      return;
    }
    shape(delta, ['type', 'signature'], [], 'the signature delta');
    if (delta.type !== 'signature_delta' || block.signed) throw new Error('the thinking signature is duplicated or malformed');
    block.signature += text(delta.signature, 'the thinking signature', 65_536);
    block.signed = true;
    return;
  }
  shape(delta, ['type', 'partial_json'], [], 'the tool input delta');
  if (delta.type !== 'input_json_delta') throw new Error('the tool_use block received another delta');
  const more = text(delta.partial_json, 'the tool input delta');
  if (block.named !== null && more !== '') throw new Error(`the tool_use block ${event.index} names its input at its start and again in a delta`);
  block.partial += more;
}

function finishBlock(block) {
  if (block.type === 'text') return { type: 'text', text: block.text };
  if (block.type === 'thinking') {
    if (!block.keyed && !block.signed) return { type: 'thinking', thinking: block.thinking };
    if (!block.signed || !block.signature) throw new Error('the thinking block has no complete signature');
    return { type: 'thinking', thinking: block.thinking, signature: block.signature };
  }
  const input = block.named ?? JSON.parse(block.partial || '{}');
  if (input === null || typeof input !== 'object' || Array.isArray(input)) throw new Error('the tool input is not an object');
  return { type: 'tool_use', id: block.id, name: block.name, input, ...(block.caller === undefined ? {} : { caller: block.caller }) };
}

function messageDelta(event) {
  shape(event, ['type', 'delta'], ['context_management', 'usage'], 'message_delta');
  const delta = shape(event.delta, ['stop_reason'], ['stop_sequence', 'container', 'stop_details'], 'the message_delta payload');
  if ((delta.container ?? null) !== null || (delta.stop_details ?? null) !== null || (event.context_management ?? null) !== null) {
    throw new Error('message_delta does not answer the governed request');
  }
  const reason = identifier(delta.stop_reason, 'the stop reason');
  if (reason !== 'tool_use' && !TERMINAL_REASONS.has(reason)) throw new Error(`stop reason ${reason} is unsupported`);
  if ((delta.stop_sequence ?? null) !== null) text(delta.stop_sequence, 'the stop sequence', 256);
  return reason;
}

export class UpstreamFailure extends Error {}

export class IncompleteAnswer extends Error {}

export class StrayToolCall extends IncompleteAnswer {}

export class GivenUp extends Error {}

export const retryable = (error) =>
  error instanceof UpstreamFailure || (error instanceof IncompleteAnswer && !(error instanceof StrayToolCall));

function refusedIn(bytes, model, tools, used) {
  const decoded = utf8(bytes, true);
  if (decoded === null) return 'the response is not UTF-8';
  const said = withLineFeeds(decoded);
  const whole = Buffer.from(said.slice(0, said.lastIndexOf('\n\n') + 2));
  if (!/^data:/m.test(whole.toString('utf8'))) return '';
  let ids = [];
  try {
    ids = frames(whole).flatMap((event) => (event.type === 'content_block_start' && event.content_block?.type === 'tool_use' ? [event.content_block.id] : []));
    parseResponse(whole, model, tools);
  } catch (error) {
    if (!retryable(error)) return error.message;
  }
  if (new Set(ids).size !== ids.length) return 'the response repeats a tool_use id';
  if (ids.some((id) => used.has(id))) return 'the model replayed a tool_use id';
  return '';
}

function parseResponse(bytes, model, tools) {
  const started = [];
  const open = new Map();
  const finished = new Map();
  const stopped = new Set();
  const strays = [];
  let lastIndex = -1;
  let stop = '';
  let state = 'initial';
  let failed = null;
  for (const event of frames(bytes)) {
    if (failed) throw new Error(`the response goes on after the upstream error ${failed.message}`);
    switch (event.type) {
      case 'ping':
        shape(event, ['type'], [], 'ping');
        if (state === 'initial' || state === 'stopped') throw new Error('ping is out of sequence');
        break;
      case 'message_start':
        if (state !== 'initial') throw new Error('message_start is out of sequence');
        messageStart(event, model);
        state = 'content';
        break;
      case 'content_block_start': {
        if (state !== 'content' || started.length >= MAX_BLOCKS) throw new Error('content_block_start is out of sequence');
        const block = startBlock(event, tools, strays);
        lastIndex = nextIndex(event, lastIndex);
        started.push(block);
        open.set(lastIndex, block);
        break;
      }
      case 'content_block_delta':
        if (state !== 'content') throw new Error('content_block_delta is out of sequence');
        appendDelta(event, open, stopped);
        break;
      case 'content_block_stop': {
        shape(event, ['type', 'index'], [], 'content_block_stop');
        if (state !== 'content') throw new Error('content_block_stop is out of sequence');
        if (stopped.has(event.index)) break;
        const block = openBlock(open, event);
        finished.set(block, finishBlock(block));
        open.delete(event.index);
        stopped.add(event.index);
        break;
      }
      case 'message_delta':
        if (state !== 'content' || open.size || stop) throw new Error('message_delta is out of sequence');
        stop = messageDelta(event);
        state = 'delta';
        break;
      case 'message_stop':
        shape(event, ['type'], [], 'message_stop');
        if (state !== 'delta') throw new Error('message_stop is out of sequence');
        state = 'stopped';
        break;
      case 'error': {
        const failure = record(shape(event, ['type', 'error'], [], 'error').error, 'the upstream error');
        failed = new UpstreamFailure(`${text(failure.type, 'the upstream error type', 64)}: ${text(failure.message ?? '', 'the upstream error message', 512)}`);
        break;
      }
      default:
        throw new Error(`response event ${String(event.type)} is unsupported`);
    }
  }
  if (failed || state !== 'stopped' || open.size || !stop || !started.length) {
    if (strays.length) throw new StrayToolCall(strays[0]);
    throw failed ?? new IncompleteAnswer('the response did not complete one message');
  }
  const blocks = started.map((block) => finished.get(block));
  const toolUseIDs = blocks.flatMap((block) => ('id' in block ? [block.id] : []));
  if (
    toolUseIDs.length > MAX_TOOL_USES ||
    new Set(toolUseIDs).size !== toolUseIDs.length ||
    (stop === 'tool_use' && toolUseIDs.length === 0) ||
    (toolUseIDs.length > 0 && stop !== 'tool_use' && stop !== 'max_tokens')
  ) {
    throw new Error('the response has an invalid tool_use completion');
  }
  if (strays.length) throw new StrayToolCall(strays[0]);
  return {
    assistant: { role: 'assistant', content: blocks },
    stop,
    terminal: stop !== 'tool_use' && stop !== 'max_tokens',
    toolUseIDs,
  };
}

const EPHEMERAL = canonical({ type: 'ephemeral' });

function withoutCacheBoundary(messages) {
  const expected = new Set(
    messages
      .map((message, index) => ({ index, message }))
      .slice(-2)
      .map(({ index, message }) => {
        if (!Array.isArray(message?.content) || !message.content.length) throw new Error(CACHE_BOUNDARY);
        return `${index}:${message.content.length - 1}`;
      }),
  );
  return messages.map((message, messageIndex) => {
    if (!Array.isArray(message?.content)) return message;
    let bounded = false;
    const content = message.content.map((block, blockIndex) => {
      if (block === null || typeof block !== 'object' || !Object.hasOwn(block, 'cache_control')) return block;
      const { cache_control: boundary, ...rest } = block;
      if (!expected.has(`${messageIndex}:${blockIndex}`) || canonical(boundary) !== EPHEMERAL) throw new Error(CACHE_BOUNDARY);
      bounded = true;
      return rest;
    });
    return bounded ? { ...message, content } : message;
  });
}

const blank = (block) => block?.type === 'text' && typeof block.text === 'string' && block.text.trim() === '';

const unsigned = (block) => block?.type === 'thinking' && (block.signature === undefined || block.signature === '');

const THOUGHT_KEYS = new Set(['type', 'thinking', 'signature']);

const blankThought = (block) =>
  unsigned(block) && typeof block.thinking === 'string' && block.thinking.trim() === '' && Object.keys(block).every((key) => THOUGHT_KEYS.has(key));

function asReplayed(message) {
  if (message?.role !== 'assistant' || !Array.isArray(message.content)) return message;
  return { ...message, content: message.content.filter((block) => !blank(block) && !blankThought(block)).map((block) => {
    if (block?.type !== 'thinking' || block.signature !== '') return block;
    const { signature, ...rest } = block;
    return rest;
  }) };
}

const silent = (message) => message?.role === 'assistant' && Array.isArray(message.content) && message.content.length === 0;

const held = (said) => ({ said, less: null });

function turnOf(message) {
  const said = canonical(message);
  if (message?.role !== 'assistant' || !Array.isArray(message.content) || !message.content.some(unsigned)) return held(said);
  const content = message.content.filter((block) => !unsigned(block));
  return { said, less: content.length ? canonical({ ...message, content }) : '' };
}

function replayedOn(history, normalized) {
  const kept = [];
  let at = 0;
  let left = false;
  for (const turn of history) {
    const next = at < normalized.length ? canonical(normalized[at]) : null;
    if (next === turn.said) kept.push(turn);
    else if (turn.less && next === turn.less) {
      kept.push(held(turn.less));
      left = true;
    } else if (turn.less === '') {
      left = true;
      continue;
    } else return null;
    at += 1;
  }
  return { kept, at, left };
}

function toolOutput(value) {
  if (typeof value !== 'string' || value.length > MAX_RESPONSE_BYTES) throw new Error('a tool_result text is invalid');
}

function toolContent(value) {
  if (typeof value === 'string') {
    toolOutput(value);
    return;
  }
  if (!Array.isArray(value) || !value.length) throw new Error('the tool_result content is invalid');
  for (const item of value) {
    const block = record(item, 'a tool_result content block');
    if (block.type === 'text') {
      shape(block, ['type', 'text'], [], 'a tool_result text block');
      toolOutput(block.text);
      continue;
    }
    shape(block, ['type', 'source'], [], 'a tool_result image block');
    const source = shape(block.source, ['type', 'media_type', 'data'], [], 'a tool_result image source');
    if (block.type !== 'image' || source.type !== 'base64' || !/^image\/[a-z0-9.+-]+$/i.test(source.media_type) || typeof source.data !== 'string') {
      throw new Error('a tool_result content block is unsupported');
    }
  }
}

function resultIDs(messages, length, expected) {
  const suffix = messages.slice(length);
  if (suffix.length !== 1) throw new Error('the request did not answer with exactly one tool-result message');
  const message = shape(suffix[0], ['role', 'content'], [], 'the tool result message');
  if (message.role !== 'user' || !Array.isArray(message.content) || !message.content.length) {
    throw new Error('the tool results are not user content');
  }
  const ids = message.content.map((block) => {
    const result = shape(block, ['type', 'tool_use_id', 'content'], ['is_error'], 'a tool_result block');
    if (result.type !== 'tool_result' || (result.is_error !== undefined && result.is_error !== true)) {
      throw new Error('a tool_result block is invalid');
    }
    toolContent(result.content);
    return identifier(result.tool_use_id, 'a tool_result id');
  });
  if (JSON.stringify(ids) !== JSON.stringify(expected)) {
    throw new Error('the tool results do not answer exactly the preceding tool_use ids');
  }
  return ids;
}

function reminded(normalized, limit, taken) {
  if (!limit || taken + 1 < limit.steps) return normalized;
  if (taken + 1 > limit.steps) throw new Error('the request goes past the governed step limit');
  const reminder = canonical({ role: 'assistant', content: [{ type: 'text', text: limit.reminder }] });
  if (canonical(normalized.at(-1)) !== reminder) throw new Error("the request at the step limit does not end with opencode's governed reminder");
  return normalized.slice(0, -1);
}

const SEALED = /^sha256:[0-9a-f]{64}$/;

export function carriedOf(value) {
  if (value === undefined || value === null) return null;
  const carried = shape(value, ['history', 'turns', 'original'], ['earlier'], 'the carried history');
  if (!SEALED.test(String(carried.history)) || !SEALED.test(String(carried.original))) throw new Error('the carried history names no digest');
  if (!Number.isSafeInteger(carried.turns) || carried.turns < 2 || carried.turns > MAX_CARRIED_TURNS) throw new Error('the carried history names no turn count it could hold');
  const earlier = carried.earlier ?? null;
  if (earlier !== null && !(Array.isArray(earlier) && earlier.length <= carried.turns - 2 && earlier.every((one) => typeof one === 'string' && SEALED.test(one)))) {
    throw new Error('the carried history names no renders it could have gone on with');
  }
  return { history: carried.history, turns: carried.turns, original: carried.original, ...(earlier === null ? {} : { earlier: [...earlier] }) };
}

const answers = (message) => Array.isArray(message?.content) && message.content.length > 0 && message.content.every((block) => block?.type === 'tool_result');

function openedOn(message, original) {
  const opened = message?.role === 'user' && Array.isArray(message.content) && message.content.length === 1 ? message.content[0] : null;
  return opened?.type === 'text' && typeof opened.text === 'string' && canonical(message) === canonical({ role: 'user', content: [{ type: 'text', text: opened.text }] }) && digest(opened.text) === original;
}

function carriedHistory(normalized, carried, opening, used) {
  if (normalized.length !== carried.turns + 1) throw new CarryRefused('the continuation does not carry exactly its governed history and one new turn');
  const prior = normalized.slice(0, carried.turns);
  if (!openedOn(prior[0], carried.original)) throw new CarryRefused('the continuation does not open on the render its history was governed by');
  if (carried.earlier) {
    const went = prior.slice(1).filter((message) => message?.role === 'user' && !answers(message) && canonical(message) !== OUTPUT_LIMIT_TURN);
    if (went.length !== carried.earlier.length || went.some((message, index) => !openedOn(message, carried.earlier[index]))) {
      throw new CarryRefused('the continuation does not carry exactly the renders its history went on with, in their order');
    }
  }
  const kept = prior.map((message) => canonical(message));
  if (historyDigest(kept) !== carried.history) throw new CarryRefused('the continuation changed the history it carries');
  const last = prior.at(-1);
  if (last?.role !== 'assistant' || !Array.isArray(last.content) || last.content.some((block) => block?.type === 'tool_use')) {
    throw new CarryRefused('the continuation carries a turn the model did not finish');
  }
  if (canonical(normalized.at(-1)) !== opening) throw new CarryRefused('the continuation adds a turn other than its render');
  for (const message of prior) {
    for (const block of Array.isArray(message.content) ? message.content : []) {
      if (block?.type !== 'tool_use') continue;
      if (used.has(block.id)) throw new CarryRefused('the carried history replays a tool_use id');
      used.add(block.id);
    }
  }
  return [...kept, opening];
}

export function conversation(prompt, model, tools, limit = null, carried = null) {
  const opening = canonical({ role: 'user', content: [{ type: 'text', text: prompt }] });
  let history = [held(opening)];
  let answered = history;
  let leavesOut = false;
  let awaiting = false;
  let asked = 0;
  let terminal = false;
  let outputLimited = false;
  let outputLimitResponses = 0;
  let pending = [];
  let taken = 0;
  let settled = null;
  let carrying = carried;
  const used = new Set();
  return {
    request(messages) {
      if (terminal) throw new Error("a request followed the model's final answer");
      if (outputLimited && outputLimitResponses > MAX_OUTPUT_LIMIT_CONTINUATIONS) {
        throw new Error('a request followed two output token limit continuations');
      }
      if (awaiting) throw new Error('requests overlapped');
      if (!Array.isArray(messages) || messages.length > MAX_MESSAGES) throw new Error('the request changed the message history');
      const normalized = reminded(withoutCacheBoundary(messages), limit, taken).map((message) => asReplayed(message)).filter((message) => !silent(message));
      if (carrying) {
        history = carriedHistory(normalized, carrying, opening, used).map((said) => held(said));
        answered = history;
        carrying = null;
      }
      const replayed = replayedOn(history, normalized);
      if (!replayed) throw new Error('the request changed the message history');
      const { kept, at } = replayed;
      if (pending.length) resultIDs(normalized, at, pending);
      else if (outputLimited) {
        if (normalized.length !== at + 1 || canonical(normalized.at(-1)) !== OUTPUT_LIMIT_TURN) {
          throw new Error('the request did not add the exact output token limit continuation');
        }
      } else if (normalized.length !== at) throw new Error('the request added a turn the model did not take');
      answered = history;
      leavesOut ||= replayed.left;
      history = [...kept, ...normalized.slice(at).map((message) => held(canonical(message)))];
      awaiting = true;
      asked += 1;
      return Boolean(limit) && taken + 1 === limit.steps;
    },
    ticket: () => (awaiting ? asked : 0),
    refusedIn: (bytes) => refusedIn(bytes, model, tools, used),
    failed(ticket = asked) {
      if (!awaiting || ticket !== asked) return;
      history = answered;
      awaiting = false;
    },
    settled: () => settled,
    response(bytes, ticket = awaiting ? asked : 0) {
      if (!ticket) throw new Error('a response arrived with no request pending');
      if (!awaiting || ticket !== asked) throw new GivenUp('a response arrived for a request that was given up');
      const reply = parseResponse(bytes, model, tools);
      if (reply.toolUseIDs.some((id) => used.has(id))) throw new Error('the model replayed a tool_use id');
      if (history.length + 1 > MAX_MESSAGES) throw new Error('the message history is too long');
      for (const id of reply.toolUseIDs) used.add(id);
      const answer = asReplayed(reply.assistant);
      const turn = turnOf(answer);
      const last = silent(answer) ? null : !leavesOut || turn.less === null ? turn : turn.less ? held(turn.less) : null;
      if (last) history = [...history, last];
      taken += 1;
      awaiting = false;
      outputLimited = reply.stop === 'max_tokens';
      outputLimitResponses = outputLimited ? outputLimitResponses + 1 : 0;
      terminal = reply.terminal;
      pending = [...reply.toolUseIDs];
      if (terminal) {
        settled = last ? { history: historyDigest(history.map((one) => one.said)), turns: history.length } : null;
        history = [];
        answered = [];
        used.clear();
      }
      return reply;
    },
  };
}
