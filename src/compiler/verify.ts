import { isAbsolute } from 'node:path';
import { createHash } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { restoredContextProvider, restoredContextSource } from './context-projection.ts';
import {
  DSH_SESSION_FORMAT_VERSION,
  fail,
  type DshSessionEvent,
  type DshSessionHeader,
} from '../ir/types.ts';

const SURFACE_EVENT_TYPES = new Set([
  'system/message',
  'developer/message',
  'user/message',
  'assistant/message',
  'tool/result',
]);

const KNOWN_CORE_TYPES = new Set([
  'turn/start',
  'turn/end',
  'step/start',
  'step/end',
  'user/message',
  'assistant/message',
  'tool/call',
  'tool/result',
  'system/message',
  'developer/message',
  'assistant/attempt',
  'request/header',
  'request/context',
  'session/end-seed',
  'session/title',
]);

const PLUGIN_RECORD_RE = /^plugin:[a-z0-9][a-z0-9._-]*(?:\/[a-z0-9][a-z0-9._-]*)*$/u;

function isLosslessJson(value: unknown, seen = new Set<unknown>()): boolean {
  if (value === null || typeof value === 'string' || typeof value === 'boolean') return true;
  if (typeof value === 'number') {
    return Number.isFinite(value) && !Object.is(value, -0);
  }
  if (typeof value !== 'object') return false;
  if (seen.has(value)) return false;
  seen.add(value);

  if (Array.isArray(value)) {
    for (let i = 0; i < value.length; i += 1) {
      if (!(i in value) || !isLosslessJson(value[i], seen)) return false;
    }
    return true;
  }

  const proto = Reflect.getPrototypeOf(value);
  if (proto !== Object.prototype && proto !== null) return false;

  for (const [, v] of Object.entries(value as Record<string, unknown>)) {
    if (v === undefined || !isLosslessJson(v, seen)) return false;
  }
  return true;
}

/**
 * Validate a DSH v4 header and event stream against DSH's storage-contract
 * and session adoption invariants.
 */
export function validateDshV4Events(
  header: DshSessionHeader,
  events: readonly DshSessionEvent[],
): void {
  if (!header || typeof header !== 'object') {
    fail('read-back-failed', 'Invalid session header');
  }
  if (header.version !== DSH_SESSION_FORMAT_VERSION) {
    fail('read-back-failed', `Header version must be ${DSH_SESSION_FORMAT_VERSION}, got ${String(header.version)}`);
  }
  if (!header.id || typeof header.id !== 'string') {
    fail('read-back-failed', 'Header id must be a non-empty string');
  }
  if (!Number.isSafeInteger(header.createdAt) || header.createdAt < 0) {
    fail('read-back-failed', `Header createdAt must be a non-negative safe integer, got ${String(header.createdAt)}`);
  }
  if (!header.cwd || !isAbsolute(header.cwd)) {
    fail('read-back-failed', `Header cwd must be an absolute path, got "${String(header.cwd)}"`);
  }
  if (typeof header.isSeeded !== 'boolean') {
    fail('read-back-failed', 'Header isSeeded must be a boolean');
  }
  if (!isLosslessJson(header)) {
    fail('read-back-failed', 'Header is not losslessly JSON-serializable');
  }

  // Mirrors DSH's `Relationships` fold: turns and steps are 1-based, each turn
  // closes its steps before `turn/end`, and every advertised tool call has an
  // exact `tool/call` → `tool/result` pair inside its step.
  const pendingTools = new Map<string, { name: unknown; arguments: unknown; started: boolean }>();
  let openTurn: number | null = null;
  let openStep: { turn: number; step: number } | null = null;
  let nextTurn = 1;
  let nextStep = 1;
  const appendedSurface: number[] = [];
  let replacedSurface = false;
  const provenance = events[0]?.type === 'plugin:session-importer/provenance'
    ? events[0].data : undefined;
  const projection = provenance?.contextProjection;
  if (projection !== undefined && (!projection || projection.version !== 1 || !Number.isSafeInteger(projection.startSeq) ||
    projection.startSeq < 1 || projection.endSeq !== events.length - 1 ||
    events[projection.startSeq]?.type !== 'turn/start' || events[projection.startSeq + 1]?.type !== 'user/message' ||
    events[projection.endSeq]?.type !== 'turn/end' || provenance?.mode !== 'full-fidelity' ||
    projection.endSeq <= projection.startSeq + 1)) {
    fail('read-back-failed', 'Invalid native context projection bounds');
  }

  const requireStep = (type: string, data: Record<string, unknown>, seq: number) => {
    if (openTurn === null || openStep === null || data.turn !== openTurn || data.step !== openStep.step) {
      fail('read-back-failed', `${type} at seq ${seq} does not match an open turn and step`);
    }
  };

  const closeTools = (type: string, seq: number) => {
    if (pendingTools.size > 0) {
      fail('read-back-failed', `${type} at seq ${seq} leaves unresolved tool call ${String(pendingTools.keys().next().value)}`);
    }
  };

  for (let i = 0; i < events.length; i += 1) {
    const ev = events[i] as unknown as Record<string, unknown>;
    if (!ev || typeof ev !== 'object' || Array.isArray(ev)) {
      fail('read-back-failed', `Event at index ${i} is not an object`);
    }
    if (!isLosslessJson(ev)) {
      fail('read-back-failed', `Event at index ${i} is not losslessly JSON-serializable`);
    }

    const type = ev.type;
    const seq = ev.seq;
    const time = ev.time;
    if (typeof type !== 'string') {
      fail('read-back-failed', `Event at index ${i} has non-string type`);
    }
    if (typeof seq !== 'number' || seq !== i) {
      fail('read-back-failed', `Non-contiguous seq at index ${i}: expected ${i}, got ${String(seq)}`);
    }
    if (typeof time !== 'number' || !Number.isSafeInteger(time) || time < 0) {
      fail('read-back-failed', `Invalid time at seq ${i}: ${String(time)}`);
    }

    if (!KNOWN_CORE_TYPES.has(type)) {
      if (ev.ignorable !== true || !PLUGIN_RECORD_RE.test(type)) {
        fail('read-back-failed', `Unknown non-ignorable event type "${type}" at seq ${i}`);
      }
    }

    const isSurface = SURFACE_EVENT_TYPES.has(type);
    const inProjection = projection !== undefined && i >= projection.startSeq;
    if (isSurface && ev.surfaceOp !== 'append') {
      const op = ev.surfaceOp as Record<string, unknown> | undefined;
      // A checkpoint or the first projection message shadows the entire archive.
      const atBoundary = inProjection ? i === projection.startSeq + 1 && openTurn !== null && openStep === null : openTurn === null;
      if (type !== 'user/message' || replacedSurface || !atBoundary || !appendedSurface.length ||
          !op || Object.keys(op).length !== 3 || op.op !== 'replace' ||
          op.startSeq !== appendedSurface[0] || op.endSeq !== appendedSurface.at(-1) ||
          events[appendedSurface[0]!]?.type !== 'user/message') {
        fail('read-back-failed', `Invalid imported surface replacement at seq ${i}`);
      }
      if (!isDeepStrictEqual(ev.sourceEventSeqs, appendedSurface)) {
        fail('read-back-failed', `Replacement sourceEventSeqs at seq ${i} must cite the complete historical prefix`);
      }
      replacedSurface = true;
    } else if (isSurface && !replacedSurface) {
      appendedSurface.push(i);
    }
    if (!isSurface && ev.surfaceOp !== undefined) {
      fail('read-back-failed', `Non-surface event "${type}" at seq ${i} must not carry surfaceOp`);
    }

    const data = ev.data as Record<string, unknown>;
    if (inProjection && (
      (type === 'turn/start' && i !== projection.startSeq) ||
      (type === 'turn/end' && i !== projection.endSeq) ||
      (i === projection.startSeq + 1 && ev.surfaceOp === 'append')
    )) fail('read-back-failed', `Invalid native projection lifecycle at seq ${i}`);
    if (type === 'turn/start') {
      if (openTurn !== null || data.turn !== nextTurn) {
        fail('read-back-failed', `turn/start at seq ${i} does not open the expected turn (turn=${String(data.turn)}, expected ${nextTurn})`);
      }
      openTurn = nextTurn;
      nextStep = 1;
      pendingTools.clear();
    } else if (type === 'turn/end') {
      if (openTurn === null || data.turn !== openTurn || openStep !== null) {
        fail('read-back-failed', `turn/end at seq ${i} does not match the open turn with no open step`);
      }
      closeTools('turn/end', i);
      openTurn = null;
      nextTurn += 1;
    } else if (type === 'step/start') {
      if (openTurn === null || data.turn !== openTurn || openStep !== null || data.step !== nextStep) {
        fail('read-back-failed', `step/start at seq ${i} does not match the open turn and next step (step=${String(data.step)}, expected ${nextStep})`);
      }
      openStep = { turn: openTurn, step: nextStep };
    } else if (type === 'step/end') {
      requireStep('step/end', data, i);
      closeTools('step/end', i);
      openStep = null;
      nextStep += 1;
    } else if (type === 'user/message') {
      if (data.role !== 'user' || typeof data.id !== 'string' || !data.id || !Array.isArray(data.content)) {
        fail('read-back-failed', `Invalid user/message payload at seq ${i}`);
      }
      const src = data.source as Record<string, unknown> | undefined;
      const validSource = inProjection ? src?.kind === restoredContextSource.kind : ev.surfaceOp === 'append'
        ? src?.kind === 'user'
        : src?.kind === 'compact-checkpoint' && typeof src.compactionId === 'string' && src.compactionId.length > 0;
      if (!validSource) {
        fail('read-back-failed', `Invalid user/message source at seq ${i}`);
      }
    } else if (type === 'session/title') {
      if (typeof data.title !== 'string' || !data.title.trim()) {
        fail('read-back-failed', `session/title at seq ${i} requires a non-empty title`);
      }
      const refs = data.messageSeqs;
      const src = data.source as Record<string, unknown> | undefined;
      if (!Array.isArray(refs) || !src || typeof src.kind !== 'string') {
        fail('read-back-failed', `Invalid session/title payload at seq ${i}`);
      }
      if ((refs.length === 0) !== (src.kind === 'user')) {
        fail('read-back-failed', `session/title at seq ${i} must cite messages unless the title is user-authored`);
      }
      for (const ref of refs) {
        if (!Number.isSafeInteger(ref) || ref >= i) {
          fail('read-back-failed', `session/title at seq ${i} cites a non-earlier message (${String(ref)})`);
        }
        const cited = events[ref as number] as unknown as Record<string, unknown>;
        const citedSource = (cited.data as Record<string, unknown>).source as Record<string, unknown> | undefined;
        if (cited.type !== 'user/message' || citedSource?.kind !== 'user') {
          fail('read-back-failed', `session/title at seq ${i} must cite human user/message events`);
        }
      }
    } else if (type === 'assistant/message') {
      const msg = data.message as Record<string, unknown> | undefined;
      if (!msg || msg.role !== 'assistant' || typeof msg.id !== 'string' || !msg.id || !Array.isArray(msg.content)) {
        fail('read-back-failed', `Invalid assistant/message payload at seq ${i}`);
      }
      if (!Array.isArray(data.stream)) {
        fail('read-back-failed', `assistant/message at seq ${i} must have an array stream`);
      }
      const src = msg.source as Record<string, unknown> | undefined;
      if (!src || src.kind !== 'model' || typeof src.provider !== 'string' || !src.provider || typeof src.model !== 'string' || !src.model) {
        fail('read-back-failed', `assistant/message at seq ${i} must have valid model source`);
      }
      if (inProjection) {
        requireStep(type, data, i);
        if (src.provider !== restoredContextProvider) fail('read-back-failed', 'Invalid native assistant projection source');
      }
      // Ensure no third-party signature or thinking blocks leaked into content
      for (const block of msg.content as Array<Record<string, unknown>>) {
        if (block && (Object.hasOwn(block, 'signature') || block.type === 'thinking' || block.type === 'redacted_thinking')) {
          fail('read-back-failed', `assistant/message at seq ${i} contains forbidden thinking/signature block`);
        }
        if (!block || block.type !== 'tool-call') continue;
        if (typeof block.id !== 'string' || !block.id || typeof block.name !== 'string') {
          fail('read-back-failed', `assistant/message at seq ${i} advertises a tool call without id/name`);
        }
        if (pendingTools.has(block.id)) {
          fail('read-back-failed', `assistant/message at seq ${i} repeats advertised tool call ${block.id}`);
        }
        pendingTools.set(block.id, { name: block.name, arguments: block.arguments, started: false });
      }
    } else if (type === 'tool/call') {
      if (typeof data.callId !== 'string' || !data.callId || typeof data.name !== 'string') {
        fail('read-back-failed', `Invalid tool/call payload at seq ${i}`);
      }
      requireStep('tool/call', data, i);
      const pending = pendingTools.get(data.callId);
      if (pending === undefined) {
        fail('read-back-failed', `tool/call ${data.callId} at seq ${i} has no advertised tool lifecycle`);
      }
      if (pending.started || pending.name !== data.name || pending.arguments !== data.arguments) {
        fail('read-back-failed', `tool/call ${data.callId} at seq ${i} does not match one advertised tool call`);
      }
      pending.started = true;
    } else if (type === 'tool/result') {
      const msg = data.message as Record<string, unknown> | undefined;
      const src = msg?.source as Record<string, unknown> | undefined;
      if (
        !msg ||
        msg.role !== 'tool' ||
        typeof msg.id !== 'string' ||
        !msg.id ||
        !src ||
        src.kind !== 'tool' ||
        typeof src.callId !== 'string' ||
        msg.toolCallId !== src.callId
      ) {
        fail('read-back-failed', `Invalid tool/result payload at seq ${i}`);
      }
      const pending = pendingTools.get(src.callId);
      if (pending === undefined) {
        fail('read-back-failed', `tool/result ${src.callId} at seq ${i} has no advertised tool lifecycle`);
      }
      if (!pending.started) {
        fail('read-back-failed', `tool/result ${src.callId} at seq ${i} was never started by tool/call`);
      }
      pendingTools.delete(src.callId);
    }
  }

  if (openTurn !== null || openStep !== null) {
    fail('read-back-failed', 'Session log has an unclosed turn or step');
  }
  if (pendingTools.size > 0) {
    fail(
      'read-back-failed',
      `Session log has ${pendingTools.size} unclosed tool/call(s): ${[...pendingTools.keys()].join(', ')}`,
    );
  }
}

/**
 * Read-back verification: validate persisted events and verify exact fidelity
 * against what the compiler produced.
 */
export function assertReadBackFidelity(
  expectedHeader: DshSessionHeader,
  expectedEvents: readonly DshSessionEvent[],
  actualHeader: DshSessionHeader,
  actualEvents: readonly DshSessionEvent[],
): void {
  const expected = Buffer.alloc(expectedEvents.length * 32);
  for (let i = 0; i < expectedEvents.length; i += 1) {
    fingerprintEvent(JSON.stringify(expectedEvents[i])).copy(expected, i * 32);
  }
  verifyPersistedEvents(expectedHeader, expected, actualHeader, actualEvents);
}

/** One SHA-256 per event: retain a small fixed-size expectation across the DSH full-log read. */
export function fingerprintEvent(serialized: string): Buffer {
  return createHash('sha256').update(serialized).digest();
}

export function verifyPersistedEvents(
  header: DshSessionHeader, fingerprints: Buffer, actualHeader: DshSessionHeader, events: readonly DshSessionEvent[],
): void {
  const expectedCount = fingerprints.length / 32;
  if (events.length !== expectedCount) {
    fail('read-back-failed', `Read-back event count mismatch: expected ${expectedCount}, got ${events.length}`);
  }
  if (!isDeepStrictEqual(actualHeader, header)) fail('read-back-failed', 'Read-back header does not match expected header');
  validateDshV4Events(actualHeader, events);
  for (let i = 0; i < events.length; i++) {
    if (!fingerprintEvent(JSON.stringify(events[i])).equals(fingerprints.subarray(i * 32, i * 32 + 32))) {
      fail('read-back-failed', `Read-back event payload mismatch at seq ${i}`);
    }
  }
}
