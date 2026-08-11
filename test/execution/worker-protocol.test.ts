import { describe, expect, it } from 'vitest'
import {
  encodeWorkerFrame,
  WorkerFrameDecoder,
  WORKER_PROTOCOL_VERSION
} from '../../apps/server/src/modules/execution/worker-protocol.js'

describe('Worker protocol', () => {
  it('decodes one length-prefixed JSON frame across arbitrary chunks', () => {
    const value = { protocolVersion: WORKER_PROTOCOL_VERSION, callId: 'call:1', command: 'node' }
    const frame = encodeWorkerFrame(value)
    const decoder = new WorkerFrameDecoder()

    expect(decoder.push(frame.subarray(0, 2))).toEqual([])
    expect(decoder.push(frame.subarray(2, 9))).toEqual([])
    expect(decoder.push(frame.subarray(9))).toEqual([value])
    expect(() => decoder.finish()).not.toThrow()
  })

  it('rejects an incomplete frame at end of input', () => {
    const decoder = new WorkerFrameDecoder()
    decoder.push(encodeWorkerFrame({ ok: true }).subarray(0, 5))
    expect(() => decoder.finish()).toThrow(SyntaxError)
  })
})
