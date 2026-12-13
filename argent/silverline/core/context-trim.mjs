/**
 * SILVERLINE W1-A (P1-76) · Portable read-only request projection trims (G1 prefix-cache-safe).
 *
 * Design invariants (DeepSeek Prompt Cache + Host red-team verified):
 * 1. Strict ALLOWLIST for real-user boundary: only role === 'user' with no source
 *    or source.kind === 'user' (and non-synthetic req id) starts a new user turn.
 *    Derived user-role messages (tool-jobs, agent-instructions, runtime-context,
 *    agent-message, schedule, compact-checkpoint, subagent-settled, model-selection,
 *    pulse-stallguard-stream, agent-memory, etc.) NEVER advance lastRealUserIdx.
 * 2. Strips unprotected reasoning/thinking/thought blocks ONLY from assistant
 *    messages strictly BEFORE lastRealUserIdx (completed historical turns).
 *    Active-turn tool loops stay 100% intact, and Turn 1..T-1 prefix bytes stay
 *    100% identical on every subsequent turn.
 * 3. Message-level source.replayState sync:
 *    - When source.replayState.blocks aligns 1:1 with content: protect blocks
 *      carrying signature/thoughtSignature/encrypted/opaque, and filter
 *      replayState.blocks in lockstep with content.
 *    - When source.replayState exists with an unknown/mismatched shape: fail
 *      closed and skip stripping that message (never leave stale replayState).
 */
export const CONTEXT_TRIM_VERSION = '2.1.0'

const REASONING_TYPES = new Set(['thinking', 'reasoning', 'thought'])

export function isRealUserMessage(msg) {
  if (!msg || msg.role !== 'user') return false
  const id = typeof msg.id === 'string' ? msg.id : ''
  if (id.startsWith('m3-v13-req-') || id.startsWith('silverline-req-')) return false
  const src = msg.source
  if (src == null) return true
  if (typeof src !== 'object') return false
  return src.kind === 'user'
}

export function isProtectedReasoningBlock(block, replayBlock = null) {
  if (!block || typeof block !== 'object') return false
  if (
    block.signature ||
    block.thoughtSignature ||
    block.replayState ||
    block.encrypted ||
    block.opaque ||
    block.preserveForReplay === true
  ) {
    return true
  }
  if (replayBlock && typeof replayBlock === 'object') {
    if (
      replayBlock.signature ||
      replayBlock.thoughtSignature ||
      replayBlock.encrypted ||
      replayBlock.opaque ||
      replayBlock.preserveForReplay === true
    ) {
      return true
    }
  }
  return false
}

function isReasoningBlock(block) {
  return Boolean(block && typeof block === 'object' && REASONING_TYPES.has(String(block.type ?? '')))
}

function blockCharLen(block) {
  if (!block || typeof block !== 'object') return 0
  if (typeof block.thinking === 'string') return block.thinking.length
  if (typeof block.reasoning === 'string') return block.reasoning.length
  if (typeof block.text === 'string') return block.text.length
  return 0
}

export function stripCompletedTurnReasoning(messages) {
  if (!Array.isArray(messages) || messages.length === 0) {
    return {
      messages: Array.isArray(messages) ? messages : [],
      strippedBlocks: 0,
      savedChars: 0,
      protectedBlocks: 0,
      skippedReplayStateMsgs: 0,
      lastRealUserIdx: -1,
    }
  }

  let lastRealUserIdx = -1
  for (let i = messages.length - 1; i >= 0; i--) {
    if (isRealUserMessage(messages[i])) {
      lastRealUserIdx = i
      break
    }
  }
  if (lastRealUserIdx <= 0) {
    return {
      messages,
      strippedBlocks: 0,
      savedChars: 0,
      protectedBlocks: 0,
      skippedReplayStateMsgs: 0,
      lastRealUserIdx,
    }
  }

  let strippedBlocks = 0
  let savedChars = 0
  let protectedBlocks = 0
  let skippedReplayStateMsgs = 0
  let anyChanged = false

  const out = messages.map((msg, idx) => {
    if (idx >= lastRealUserIdx || msg?.role !== 'assistant' || !Array.isArray(msg.content)) {
      return msg
    }

    const hasReplayState = msg.source && typeof msg.source === 'object' && msg.source.replayState != null
    const replayBlocks = hasReplayState ? msg.source.replayState.blocks : null
    const canSyncReplay =
      !hasReplayState ||
      (Array.isArray(replayBlocks) && replayBlocks.length === msg.content.length)

    if (!canSyncReplay) {
      if (msg.content.some((b) => isReasoningBlock(b))) {
        skippedReplayStateMsgs += 1
      }
      return msg
    }

    const keepIndices = []
    let msgStripped = 0
    let msgSaved = 0
    let msgProtected = 0

    for (let bi = 0; bi < msg.content.length; bi++) {
      const block = msg.content[bi]
      const replayBlock = Array.isArray(replayBlocks) ? replayBlocks[bi] : null
      if (isReasoningBlock(block)) {
        if (isProtectedReasoningBlock(block, replayBlock)) {
          msgProtected += 1
          keepIndices.push(bi)
        } else {
          msgStripped += 1
          msgSaved += blockCharLen(block)
        }
      } else {
        keepIndices.push(bi)
      }
    }

    protectedBlocks += msgProtected
    if (msgStripped === 0 || keepIndices.length === 0) return msg

    strippedBlocks += msgStripped
    savedChars += msgSaved
    anyChanged = true

    const nextContent = keepIndices.map((bi) => msg.content[bi])
    if (hasReplayState && Array.isArray(replayBlocks)) {
      const nextReplayBlocks = keepIndices.map((bi) => replayBlocks[bi])
      return {
        ...msg,
        content: nextContent,
        source: {
          ...msg.source,
          replayState: {
            ...msg.source.replayState,
            blocks: nextReplayBlocks,
          },
        },
      }
    }
    return { ...msg, content: nextContent }
  })

  return {
    messages: anyChanged ? out : messages,
    strippedBlocks,
    savedChars,
    protectedBlocks,
    skippedReplayStateMsgs,
    lastRealUserIdx,
  }
}
