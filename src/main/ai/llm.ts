import type { AiApiProtocol, AiToolCallInfo } from '@shared/types'

export interface ChatToolCall {
  id: string
  name: string
  arguments: string
}

export type ChatMessage =
  | { role: 'system' | 'user'; content: string }
  | { role: 'assistant'; content: string; toolCalls?: ChatToolCall[] }
  | { role: 'tool'; toolCallId: string; content: string }

export interface ChatFunctionDef {
  name: string
  description: string
  parameters: Record<string, unknown>
}

export interface ChatCompletionResult {
  content: string
  reasoning: string
  toolCalls: ChatToolCall[]
  finishReason: string | null
}

export interface FetchInitLike {
  method?: string
  headers?: Record<string, string>
  body?: string
  signal?: AbortSignal
}

export type FetchLike = (url: string, init?: FetchInitLike) => Promise<Response>

export interface ChatCompletionOptions {
  baseUrl: string
  apiKey: string | null
  model: string
  messages: ChatMessage[]
  tools: ChatFunctionDef[]
  signal: AbortSignal
  onDelta?: (text: string) => void
  onReasoningDelta?: (text: string) => void
  /** Some relays reject `stream: true`; caller can disable. */
  stream?: boolean
  apiProtocol?: AiApiProtocol
  customHeaders?: Record<string, string>
  /** Injected transport; production wires the Electron proxy fetch. */
  fetchImpl?: FetchLike
  /** Optional output token cap (used by connectivity ping). */
  maxTokens?: number
}

const REQUEST_TIMEOUT_MS = 120_000
const RESERVED_HEADERS = new Set([
  'content-type',
  'accept',
  'authorization',
  'x-api-key',
  'anthropic-version'
])

function asString(value: unknown): string | null {
  return typeof value === 'string' ? value : null
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null
}

function parseJsonSafe(text: string): Record<string, unknown> | null {
  try {
    const parsed = JSON.parse(text)
    return asRecord(parsed)
  } catch {
    return null
  }
}

function errorMessageOf(obj: Record<string, unknown> | null): string | null {
  if (!obj) return null
  const err = asRecord(obj.error)
  const msg = asString(err?.message) ?? asString(obj.message)
  return msg && msg.trim() ? msg : null
}

function mergeHeaders(
  customHeaders: Record<string, string> | undefined,
  base: Record<string, string>
): Record<string, string> {
  const out: Record<string, string> = {}
  if (customHeaders) {
    for (const [key, value] of Object.entries(customHeaders)) {
      if (typeof key !== 'string' || typeof value !== 'string') continue
      if (RESERVED_HEADERS.has(key.toLowerCase())) continue
      out[key] = value
    }
  }
  for (const [key, value] of Object.entries(base)) out[key] = value
  return out
}

function endpointFor(protocol: AiApiProtocol, baseUrl: string): string {
  const base = baseUrl.replace(/\/+$/, '')
  if (protocol === 'openai-responses') return `${base}/responses`
  if (protocol === 'anthropic-messages') return `${base}/messages`
  return `${base}/chat/completions`
}

function buildRequestHeaders(
  protocol: AiApiProtocol,
  apiKey: string | null,
  stream: boolean,
  customHeaders: Record<string, string> | undefined
): Record<string, string> {
  const base: Record<string, string> = {
    'Content-Type': 'application/json',
    Accept: stream ? 'text/event-stream' : 'application/json'
  }
  if (protocol === 'anthropic-messages') {
    base['anthropic-version'] = '2023-06-01'
    if (apiKey) base['x-api-key'] = apiKey
  } else if (apiKey) {
    base.Authorization = `Bearer ${apiKey}`
  }
  return mergeHeaders(customHeaders, base)
}

/* ------------------------------------------------------------------ */
/* Request body builders (pure, exported for tests)                    */
/* ------------------------------------------------------------------ */

export function buildOpenAiCompletionsBody(
  model: string,
  messages: ChatMessage[],
  tools: ChatFunctionDef[],
  stream: boolean,
  maxTokens?: number
): Record<string, unknown> {
  const wire = messages.map((m) => {
    if (m.role === 'assistant') {
      const out: Record<string, unknown> = { role: 'assistant', content: m.content ?? '' }
      if (m.toolCalls && m.toolCalls.length > 0) {
        out.tool_calls = m.toolCalls.map((call) => ({
          id: call.id,
          type: 'function',
          function: { name: call.name, arguments: call.arguments }
        }))
      }
      return out
    }
    if (m.role === 'tool') {
      return { role: 'tool', tool_call_id: m.toolCallId, content: m.content }
    }
    return { role: m.role, content: m.content }
  })
  const body: Record<string, unknown> = { model, messages: wire, stream }
  if (tools.length > 0) {
    body.tools = tools.map((t) => ({
      type: 'function',
      function: { name: t.name, description: t.description, parameters: t.parameters }
    }))
    body.tool_choice = 'auto'
  }
  if (maxTokens && maxTokens > 0) body.max_tokens = maxTokens
  return body
}

export function buildOpenAiResponsesBody(
  model: string,
  messages: ChatMessage[],
  tools: ChatFunctionDef[],
  stream: boolean,
  maxTokens?: number
): Record<string, unknown> {
  const systemParts: string[] = []
  const input: Array<Record<string, unknown>> = []
  for (const m of messages) {
    if (m.role === 'system') {
      if (m.content) systemParts.push(m.content)
      continue
    }
    if (m.role === 'user') {
      input.push({
        type: 'message',
        role: 'user',
        content: [{ type: 'input_text', text: m.content }]
      })
      continue
    }
    if (m.role === 'assistant') {
      if (m.content) {
        input.push({
          type: 'message',
          role: 'assistant',
          content: [{ type: 'output_text', text: m.content }]
        })
      }
      for (const tc of m.toolCalls ?? []) {
        input.push({
          type: 'function_call',
          call_id: tc.id,
          name: tc.name,
          arguments: tc.arguments
        })
      }
      continue
    }
    if (m.role === 'tool') {
      input.push({
        type: 'function_call_output',
        call_id: m.toolCallId,
        output: m.content
      })
    }
  }
  const body: Record<string, unknown> = { model, input, stream }
  if (systemParts.length > 0) body.instructions = systemParts.join('\n\n')
  if (tools.length > 0) {
    body.tools = tools.map((t) => ({
      type: 'function',
      name: t.name,
      description: t.description,
      parameters: t.parameters
    }))
    body.tool_choice = 'auto'
  }
  if (maxTokens && maxTokens > 0) body.max_output_tokens = maxTokens
  return body
}

function safeJsonObject(raw: string): Record<string, unknown> {
  try {
    const parsed = JSON.parse(raw || '{}')
    return asRecord(parsed) ?? {}
  } catch {
    return {}
  }
}

export function buildAnthropicMessagesBody(
  model: string,
  messages: ChatMessage[],
  tools: ChatFunctionDef[],
  stream: boolean,
  maxTokens = 8192
): Record<string, unknown> {
  const systemParts: string[] = []
  const wire: Array<{ role: 'user' | 'assistant'; content: Array<Record<string, unknown>> }> = []
  const push = (role: 'user' | 'assistant', blocks: Array<Record<string, unknown>>): void => {
    if (blocks.length === 0) return
    const last = wire[wire.length - 1]
    if (last && last.role === role) {
      last.content.push(...blocks)
    } else {
      wire.push({ role, content: blocks.slice() })
    }
  }
  for (const m of messages) {
    if (m.role === 'system') {
      if (m.content) systemParts.push(m.content)
      continue
    }
    if (m.role === 'user') {
      // Anthropic rejects empty text blocks; skip empty user content.
      if (m.content) push('user', [{ type: 'text', text: m.content }])
      continue
    }
    if (m.role === 'assistant') {
      const blocks: Array<Record<string, unknown>> = []
      if (m.content) blocks.push({ type: 'text', text: m.content })
      for (const tc of m.toolCalls ?? []) {
        blocks.push({
          type: 'tool_use',
          id: tc.id,
          name: tc.name,
          input: safeJsonObject(tc.arguments)
        })
      }
      // Skip assistant turns that have neither text nor tool calls (no empty text block).
      push('assistant', blocks)
      continue
    }
    if (m.role === 'tool') {
      push('user', [
        { type: 'tool_result', tool_use_id: m.toolCallId, content: m.content }
      ])
    }
  }
  const body: Record<string, unknown> = {
    model,
    max_tokens: maxTokens,
    stream,
    messages: wire
  }
  if (systemParts.length > 0) body.system = systemParts.join('\n\n')
  if (tools.length > 0) {
    body.tools = tools.map((t) => ({
      name: t.name,
      description: t.description,
      input_schema: t.parameters
    }))
  }
  return body
}

function buildRequestBody(
  protocol: AiApiProtocol,
  options: ChatCompletionOptions,
  stream: boolean
): Record<string, unknown> {
  if (protocol === 'openai-responses') {
    return buildOpenAiResponsesBody(
      options.model,
      options.messages,
      options.tools,
      stream,
      options.maxTokens
    )
  }
  if (protocol === 'anthropic-messages') {
    return buildAnthropicMessagesBody(
      options.model,
      options.messages,
      options.tools,
      stream,
      options.maxTokens ?? 8192
    )
  }
  return buildOpenAiCompletionsBody(
    options.model,
    options.messages,
    options.tools,
    stream,
    options.maxTokens
  )
}

/* ------------------------------------------------------------------ */
/* SSE reader                                                          */
/* ------------------------------------------------------------------ */

async function readSse(
  body: ReadableStream<Uint8Array>,
  onPayload: (payload: string) => void
): Promise<void> {
  const decoder = new TextDecoder('utf-8')
  let buffer = ''
  let done = false
  const handleLine = (rawLine: string): boolean => {
    const line = rawLine.replace(/\r$/, '')
    if (!line.startsWith('data:')) return false
    const payload = line.slice(5).trim()
    if (!payload) return false
    if (payload === '[DONE]') return true
    onPayload(payload)
    return false
  }
  const reader = body.getReader()
  while (!done) {
    const chunk = await reader.read()
    if (chunk.done) break
    buffer += decoder.decode(chunk.value, { stream: true })
    let nl = buffer.indexOf('\n')
    while (nl !== -1) {
      const line = buffer.slice(0, nl)
      buffer = buffer.slice(nl + 1)
      if (handleLine(line)) {
        done = true
        break
      }
      nl = buffer.indexOf('\n')
    }
  }
  if (!done && buffer.trim()) handleLine(buffer)
}

/* ------------------------------------------------------------------ */
/* openai-completions                                                  */
/* ------------------------------------------------------------------ */

interface RawToolCallDelta {
  index?: number
  id?: string
  function?: { name?: string; arguments?: string }
}

interface CompletionsState {
  content: string
  reasoning: string
  calls: Map<number, { id: string; name: string; arguments: string }>
  finishReason: string | null
}

function applyCompletionsToolDelta(state: CompletionsState, delta: RawToolCallDelta): void {
  const index = typeof delta.index === 'number' ? delta.index : 0
  let entry = state.calls.get(index)
  if (!entry) {
    entry = { id: delta.id || `call_${index}`, name: '', arguments: '' }
    state.calls.set(index, entry)
  }
  if (delta.id) entry.id = delta.id
  if (delta.function?.name) entry.name += delta.function.name
  if (typeof delta.function?.arguments === 'string') entry.arguments += delta.function.arguments
}

function parseCompletionsStreamPayload(
  payload: string,
  state: CompletionsState,
  onDelta: (text: string) => void,
  onReasoningDelta: (text: string) => void
): void {
  const chunk = parseJsonSafe(payload)
  if (!chunk) return
  const err = errorMessageOf(chunk)
  if (err) throw new Error(err)
  const choices = Array.isArray(chunk.choices) ? chunk.choices : []
  const choice = asRecord(choices[0])
  if (!choice) return
  if (typeof choice.finish_reason === 'string') state.finishReason = choice.finish_reason
  const delta = asRecord(choice.delta)
  if (!delta) return
  const content = asString(delta.content)
  if (content) {
    state.content += content
    onDelta(content)
  }
  const reasoning = asString(delta.reasoning_content) ?? asString(delta.reasoning)
  if (reasoning) {
    state.reasoning += reasoning
    onReasoningDelta(reasoning)
  }
  if (Array.isArray(delta.tool_calls)) {
    for (const raw of delta.tool_calls) {
      const tc = asRecord(raw)
      if (tc) applyCompletionsToolDelta(state, tc as RawToolCallDelta)
    }
  }
}

function parseCompletionsNonStream(
  json: Record<string, unknown>,
  onDelta: (text: string) => void,
  onReasoningDelta: (text: string) => void
): ChatCompletionResult {
  const err = errorMessageOf(json)
  if (err) throw new Error(err)
  const choices = Array.isArray(json.choices) ? json.choices : []
  const choice = asRecord(choices[0])
  const message = asRecord(choice?.message)
  const content = asString(message?.content) ?? ''
  const reasoning =
    asString(message?.reasoning_content) ?? asString(message?.reasoning) ?? ''
  const rawCalls = Array.isArray(message?.tool_calls) ? message?.tool_calls : []
  const toolCalls: ChatToolCall[] = []
  rawCalls.forEach((raw, idx) => {
    const tc = asRecord(raw)
    if (!tc) return
    const fn = asRecord(tc.function)
    toolCalls.push({
      id: asString(tc.id) ?? `call_${idx}`,
      name: asString(fn?.name) ?? '',
      arguments: asString(fn?.arguments) ?? '{}'
    })
  })
  if (content) onDelta(content)
  if (reasoning) onReasoningDelta(reasoning)
  return {
    content,
    reasoning,
    toolCalls,
    finishReason: asString(choice?.finish_reason) ?? null
  }
}

/* ------------------------------------------------------------------ */
/* openai-responses                                                    */
/* ------------------------------------------------------------------ */

interface ResponsesCallEntry {
  callId: string
  name: string
  arguments: string
}

interface ResponsesState {
  content: string
  reasoning: string
  calls: Map<string, ResponsesCallEntry>
  order: string[]
  itemIdToKey: Map<string, string>
  finishReason: string | null
  completed: Record<string, unknown> | null
}

function ensureResponsesCall(state: ResponsesState, key: string): ResponsesCallEntry {
  let entry = state.calls.get(key)
  if (!entry) {
    entry = { callId: '', name: '', arguments: '' }
    state.calls.set(key, entry)
    state.order.push(key)
  }
  return entry
}

function responsesEventKey(state: ResponsesState, ev: Record<string, unknown>): string | null {
  const item = asRecord(ev.item)
  const itemId = asString(ev.item_id) ?? asString(item?.id)
  if (itemId) {
    const mapped = state.itemIdToKey.get(itemId)
    if (mapped) return mapped
  }
  if (typeof ev.output_index === 'number') return `idx:${ev.output_index}`
  if (itemId) return `id:${itemId}`
  return null
}

function parseResponsesStreamPayload(
  payload: string,
  state: ResponsesState,
  onDelta: (text: string) => void,
  onReasoningDelta: (text: string) => void
): void {
  const ev = parseJsonSafe(payload)
  if (!ev) return
  const type = asString(ev.type) ?? ''
  if (type === 'response.output_text.delta') {
    const delta = asString(ev.delta)
    if (delta) {
      state.content += delta
      onDelta(delta)
    }
    return
  }
  if (type === 'response.reasoning_summary_text.delta' || type === 'response.reasoning_text.delta') {
    const delta = asString(ev.delta)
    if (delta) {
      state.reasoning += delta
      onReasoningDelta(delta)
    }
    return
  }
  if (type === 'response.output_item.added') {
    const item = asRecord(ev.item)
    if (!item || item.type !== 'function_call') return
    const itemId = asString(item.id)
    const key =
      typeof ev.output_index === 'number'
        ? `idx:${ev.output_index}`
        : itemId
          ? `id:${itemId}`
          : `call:${state.order.length}`
    if (itemId) state.itemIdToKey.set(itemId, key)
    const entry = ensureResponsesCall(state, key)
    entry.callId = asString(item.call_id) ?? itemId ?? entry.callId
    entry.name = asString(item.name) ?? entry.name
    if (typeof item.arguments === 'string' && item.arguments) {
      entry.arguments = item.arguments
    }
    return
  }
  if (type === 'response.function_call_arguments.delta') {
    const key = responsesEventKey(state, ev)
    if (!key) return
    const entry = ensureResponsesCall(state, key)
    const itemId = asString(ev.item_id)
    if (itemId) state.itemIdToKey.set(itemId, key)
    const delta = asString(ev.delta)
    if (delta) entry.arguments += delta
    return
  }
  if (type === 'response.function_call_arguments.done') {
    const key = responsesEventKey(state, ev)
    if (!key) return
    const entry = ensureResponsesCall(state, key)
    const args = asString(ev.arguments)
    if (args !== null) entry.arguments = args
    const name = asString(ev.name)
    if (name) entry.name = name
    return
  }
  if (type === 'response.output_item.done') {
    const item = asRecord(ev.item)
    if (!item || item.type !== 'function_call') return
    const itemId = asString(item.id)
    const mapped = itemId ? state.itemIdToKey.get(itemId) : undefined
    const key =
      mapped ??
      (typeof ev.output_index === 'number'
        ? `idx:${ev.output_index}`
        : itemId
          ? `id:${itemId}`
          : null)
    if (!key) return
    if (itemId) state.itemIdToKey.set(itemId, key)
    const entry = ensureResponsesCall(state, key)
    const callId = asString(item.call_id) ?? itemId
    if (callId) entry.callId = callId
    const name = asString(item.name)
    if (name) entry.name = name
    if (typeof item.arguments === 'string') entry.arguments = item.arguments
    return
  }
  if (type === 'response.completed') {
    const response = asRecord(ev.response)
    if (response) {
      state.completed = response
      const status = asString(response.status)
      if (status) state.finishReason = status
    }
    return
  }
  if (type === 'response.failed') {
    const response = asRecord(ev.response)
    const msg =
      errorMessageOf(response) ?? errorMessageOf(ev) ?? 'OpenAI Responses 请求失败'
    throw new Error(msg)
  }
  if (type === 'error') {
    const msg = errorMessageOf(ev) ?? '模型接口返回错误'
    throw new Error(msg)
  }
}

function extractResponsesOutput(output: unknown): {
  content: string
  reasoning: string
  toolCalls: ChatToolCall[]
} {
  let content = ''
  let reasoning = ''
  const toolCalls: ChatToolCall[] = []
  if (!Array.isArray(output)) return { content, reasoning, toolCalls }
  for (const raw of output) {
    const item = asRecord(raw)
    if (!item) continue
    const type = asString(item.type)
    if (type === 'message') {
      if (typeof item.content === 'string') {
        content += item.content
        continue
      }
      const parts = Array.isArray(item.content) ? item.content : []
      for (const rawPart of parts) {
        const part = asRecord(rawPart)
        const text = asString(part?.text)
        if (text) content += text
      }
      continue
    }
    if (type === 'reasoning') {
      const parts = Array.isArray(item.summary)
        ? item.summary
        : Array.isArray(item.content)
          ? item.content
          : []
      for (const rawPart of parts) {
        const part = asRecord(rawPart)
        const text = asString(part?.text)
        if (text) reasoning += text
      }
      continue
    }
    if (type === 'function_call') {
      toolCalls.push({
        id: asString(item.call_id) ?? asString(item.id) ?? `call_${toolCalls.length}`,
        name: asString(item.name) ?? '',
        arguments: asString(item.arguments) ?? '{}'
      })
    }
  }
  return { content, reasoning, toolCalls }
}

function parseResponsesNonStream(
  json: Record<string, unknown>,
  onDelta: (text: string) => void,
  onReasoningDelta: (text: string) => void
): ChatCompletionResult {
  const err = errorMessageOf(json)
  if (err) throw new Error(err)
  const extracted = extractResponsesOutput(json.output)
  if (extracted.content) onDelta(extracted.content)
  if (extracted.reasoning) onReasoningDelta(extracted.reasoning)
  return {
    content: extracted.content,
    reasoning: extracted.reasoning,
    toolCalls: extracted.toolCalls,
    finishReason: asString(json.status) ?? asString(json.finish_reason) ?? null
  }
}

/* ------------------------------------------------------------------ */
/* anthropic-messages                                                  */
/* ------------------------------------------------------------------ */

interface AnthropicBlock {
  type: 'text' | 'thinking' | 'tool_use'
  id: string
  name: string
  arguments: string
}

interface AnthropicState {
  content: string
  reasoning: string
  blocks: Map<number, AnthropicBlock>
  finishReason: string | null
}

function ensureAnthropicBlock(
  state: AnthropicState,
  index: number,
  type: AnthropicBlock['type']
): AnthropicBlock {
  let block = state.blocks.get(index)
  if (!block) {
    block = { type, id: '', name: '', arguments: '' }
    state.blocks.set(index, block)
  }
  return block
}

function parseAnthropicStreamPayload(
  payload: string,
  state: AnthropicState,
  onDelta: (text: string) => void,
  onReasoningDelta: (text: string) => void
): void {
  const ev = parseJsonSafe(payload)
  if (!ev) return
  const type = asString(ev.type) ?? ''
  if (type === 'content_block_start') {
    const index = typeof ev.index === 'number' ? ev.index : 0
    const cb = asRecord(ev.content_block)
    if (!cb) return
    const blockType = asString(cb.type)
    if (blockType === 'text') {
      const block = ensureAnthropicBlock(state, index, 'text')
      const text = asString(cb.text)
      if (text) {
        block.arguments += text
        state.content += text
        onDelta(text)
      }
      return
    }
    if (blockType === 'thinking') {
      const block = ensureAnthropicBlock(state, index, 'thinking')
      const thinking = asString(cb.thinking)
      if (thinking) {
        block.arguments += thinking
        state.reasoning += thinking
        onReasoningDelta(thinking)
      }
      return
    }
    if (blockType === 'tool_use') {
      const block = ensureAnthropicBlock(state, index, 'tool_use')
      block.id = asString(cb.id) ?? ''
      block.name = asString(cb.name) ?? ''
      const input = asRecord(cb.input)
      if (input && Object.keys(input).length > 0) {
        block.arguments = JSON.stringify(input)
      }
    }
    return
  }
  if (type === 'content_block_delta') {
    const index = typeof ev.index === 'number' ? ev.index : 0
    const delta = asRecord(ev.delta)
    if (!delta) return
    const deltaType = asString(delta.type) ?? ''
    if (deltaType === 'text_delta') {
      const text = asString(delta.text)
      if (text) {
        ensureAnthropicBlock(state, index, 'text').arguments += text
        state.content += text
        onDelta(text)
      }
      return
    }
    if (deltaType === 'thinking_delta') {
      const thinking = asString(delta.thinking)
      if (thinking) {
        ensureAnthropicBlock(state, index, 'thinking').arguments += thinking
        state.reasoning += thinking
        onReasoningDelta(thinking)
      }
      return
    }
    if (deltaType === 'input_json_delta') {
      const block = ensureAnthropicBlock(state, index, 'tool_use')
      const partial = asString(delta.partial_json)
      if (partial) block.arguments += partial
    }
    return
  }
  if (type === 'message_delta') {
    const delta = asRecord(ev.delta)
    const stopReason = asString(delta?.stop_reason)
    if (stopReason) state.finishReason = stopReason
    return
  }
  if (type === 'error') {
    const err = asRecord(ev.error)
    const msg = asString(err?.message) ?? errorMessageOf(ev) ?? '模型接口返回错误'
    throw new Error(msg)
  }
}

function anthropicToolCallsFromBlocks(state: AnthropicState): ChatToolCall[] {
  const entries = [...state.blocks.entries()].sort((a, b) => a[0] - b[0])
  const calls: ChatToolCall[] = []
  for (const [index, block] of entries) {
    if (block.type !== 'tool_use') continue
    calls.push({
      id: block.id || `tool_${index}`,
      name: block.name,
      arguments: block.arguments || '{}'
    })
  }
  return calls
}

function parseAnthropicNonStream(
  json: Record<string, unknown>,
  onDelta: (text: string) => void,
  onReasoningDelta: (text: string) => void
): ChatCompletionResult {
  const err = errorMessageOf(json)
  if (err) throw new Error(err)
  let content = ''
  let reasoning = ''
  const toolCalls: ChatToolCall[] = []
  const blocks = Array.isArray(json.content) ? json.content : []
  blocks.forEach((raw, idx) => {
    const block = asRecord(raw)
    if (!block) return
    const type = asString(block.type)
    if (type === 'text') {
      content += asString(block.text) ?? ''
      return
    }
    if (type === 'thinking') {
      reasoning += asString(block.thinking) ?? ''
      return
    }
    if (type === 'tool_use') {
      toolCalls.push({
        id: asString(block.id) ?? `tool_${idx}`,
        name: asString(block.name) ?? '',
        arguments: JSON.stringify(block.input ?? {})
      })
    }
  })
  if (content) onDelta(content)
  if (reasoning) onReasoningDelta(reasoning)
  return {
    content,
    reasoning,
    toolCalls,
    finishReason: asString(json.stop_reason) ?? null
  }
}

/* ------------------------------------------------------------------ */
/* Unified entry point                                                 */
/* ------------------------------------------------------------------ */

/**
 * Calls a configured AI endpoint in the main process only.
 * Supports openai-completions / openai-responses / anthropic-messages with
 * SSE streaming and non-streaming responses, including reasoning/thinking deltas.
 */
export async function chatCompletion(options: ChatCompletionOptions): Promise<ChatCompletionResult> {
  const protocol: AiApiProtocol = options.apiProtocol ?? 'openai-completions'
  const stream = options.stream !== false
  const fetchImpl: FetchLike =
    options.fetchImpl ?? ((url, init) => fetch(url, init as RequestInit))
  const headers = buildRequestHeaders(protocol, options.apiKey, stream, options.customHeaders)
  const url = endpointFor(protocol, options.baseUrl)
  const body = buildRequestBody(protocol, options, stream)
  const onDelta = (text: string): void => {
    if (text) options.onDelta?.(text)
  }
  const onReasoningDelta = (text: string): void => {
    if (text) options.onReasoningDelta?.(text)
  }

  const localController = new AbortController()
  const timer = setTimeout(() => localController.abort(), REQUEST_TIMEOUT_MS)
  const onOuterAbort = (): void => localController.abort()
  if (options.signal.aborted) localController.abort()
  else options.signal.addEventListener('abort', onOuterAbort, { once: true })

  try {
    const res = await fetchImpl(url, {
      method: 'POST',
      headers,
      body: JSON.stringify(body),
      signal: localController.signal
    })
    if (!res.ok) {
      const text = await res.text().catch(() => '')
      const detail = text.slice(0, 500)
      throw new Error(`模型接口返回 HTTP ${res.status}${detail ? `：${detail}` : ''}`)
    }
    const contentType = res.headers.get('content-type') || ''
    if (!stream || !contentType.includes('text/event-stream') || !res.body) {
      const json = (await res.json()) as Record<string, unknown>
      if (protocol === 'openai-responses') {
        return parseResponsesNonStream(json, onDelta, onReasoningDelta)
      }
      if (protocol === 'anthropic-messages') {
        return parseAnthropicNonStream(json, onDelta, onReasoningDelta)
      }
      return parseCompletionsNonStream(json, onDelta, onReasoningDelta)
    }

    if (protocol === 'openai-responses') {
      const state: ResponsesState = {
        content: '',
        reasoning: '',
        calls: new Map(),
        order: [],
        itemIdToKey: new Map(),
        finishReason: null,
        completed: null
      }
      await readSse(res.body, (payload) =>
        parseResponsesStreamPayload(payload, state, onDelta, onReasoningDelta)
      )
      let content = state.content
      let reasoning = state.reasoning
      let toolCalls: ChatToolCall[] = state.order
        .map((key) => state.calls.get(key))
        .filter((c): c is ResponsesCallEntry => Boolean(c))
        .map((c, idx) => ({
          id: c.callId || `call_${idx}`,
          name: c.name,
          arguments: c.arguments || '{}'
        }))
      if (state.completed && (toolCalls.length === 0 || !content || !reasoning)) {
        const fallback = extractResponsesOutput(state.completed.output)
        if (!content && fallback.content) content = fallback.content
        if (!reasoning && fallback.reasoning) reasoning = fallback.reasoning
        if (toolCalls.length === 0 && fallback.toolCalls.length > 0) {
          toolCalls = fallback.toolCalls
        }
      }
      return { content, reasoning, toolCalls, finishReason: state.finishReason }
    }

    if (protocol === 'anthropic-messages') {
      const state: AnthropicState = {
        content: '',
        reasoning: '',
        blocks: new Map(),
        finishReason: null
      }
      await readSse(res.body, (payload) =>
        parseAnthropicStreamPayload(payload, state, onDelta, onReasoningDelta)
      )
      return {
        content: state.content,
        reasoning: state.reasoning,
        toolCalls: anthropicToolCallsFromBlocks(state),
        finishReason: state.finishReason
      }
    }

    const state: CompletionsState = {
      content: '',
      reasoning: '',
      calls: new Map(),
      finishReason: null
    }
    await readSse(res.body, (payload) =>
      parseCompletionsStreamPayload(payload, state, onDelta, onReasoningDelta)
    )
    const toolCalls = [...state.calls.entries()]
      .sort((a, b) => a[0] - b[0])
      .map(([, c]) => ({ id: c.id, name: c.name, arguments: c.arguments || '{}' }))
    return {
      content: state.content,
      reasoning: state.reasoning,
      toolCalls,
      finishReason: state.finishReason
    }
  } catch (err) {
    if (options.signal.aborted) throw new Error('请求已取消')
    throw err instanceof Error ? err : new Error(String(err))
  } finally {
    clearTimeout(timer)
    options.signal.removeEventListener('abort', onOuterAbort)
  }
}

export interface TestProviderConnectionOptions {
  baseUrl: string
  apiKey: string | null
  model: string
  apiProtocol?: AiApiProtocol
  stream?: boolean
  customHeaders?: Record<string, string>
  fetchImpl?: FetchLike
}

/** Minimal connectivity test used by the settings UI (supports all protocols/headers/proxy). */
export async function testProviderConnection(
  optionsOrBaseUrl: TestProviderConnectionOptions | string,
  apiKeyArg?: string | null,
  modelArg?: string
): Promise<{ ok: boolean; model: string; message: string }> {
  const options: TestProviderConnectionOptions =
    typeof optionsOrBaseUrl === 'string'
      ? { baseUrl: optionsOrBaseUrl, apiKey: apiKeyArg ?? null, model: modelArg ?? '' }
      : optionsOrBaseUrl
  const { baseUrl, apiKey, model } = options
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), 20_000)
  try {
    await chatCompletion({
      baseUrl,
      apiKey,
      model,
      apiProtocol: options.apiProtocol ?? 'openai-completions',
      stream: options.stream === true,
      customHeaders: options.customHeaders,
      fetchImpl: options.fetchImpl,
      messages: [{ role: 'user', content: 'ping' }],
      tools: [],
      signal: controller.signal,
      maxTokens: 32
    })
    return { ok: true, model, message: '连接成功，模型已响应' }
  } catch (err) {
    return { ok: false, model, message: err instanceof Error ? err.message : String(err) }
  } finally {
    clearTimeout(timer)
  }
}

/** Serializes tool call info into a compact audit/result summary. */
export function summarizeCallOutput(output: string, max = 300): string {
  const oneLine = output.replace(/\s+/g, ' ').trim()
  return oneLine.length > max ? `${oneLine.slice(0, max)}…` : oneLine
}

export type { AiToolCallInfo }
