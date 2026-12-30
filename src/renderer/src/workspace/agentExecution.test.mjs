import test from 'node:test'
import assert from 'node:assert/strict'
import {
  callActionLabel,
  callNeedsAttention,
  countAppliedChanges,
  isModificationCall,
  summarizeExecution
} from './agentExecution.ts'

test('Tool names map to human action labels with an unknown-name fallback', () => {
  assert.equal(callActionLabel('exec_command'), '执行命令')
  assert.equal(callActionLabel('write_file'), '保存文件')
  assert.equal(callActionLabel('read_file'), '读取文件')
  assert.equal(callActionLabel('custom_tool'), 'custom_tool')
})

test('Modification calls match the existing change definition', () => {
  assert.equal(isModificationCall({ name: 'write_file', risk: 'low' }), true)
  assert.equal(isModificationCall({ name: 'exec_command', risk: 'medium' }), true)
  assert.equal(isModificationCall({ name: 'exec_command', risk: 'high' }), true)
  assert.equal(isModificationCall({ name: 'exec_command', risk: 'low' }), false)
  assert.equal(isModificationCall({ name: 'read_file', risk: 'low' }), false)
})

test('Only applied change calls count as modifications', () => {
  const calls = [
    { name: 'write_file', risk: 'low', status: 'completed', outcome: 'written' },
    { name: 'write_file', risk: 'low', status: 'failed', outcome: 'error' },
    { name: 'exec_command', risk: 'medium', status: 'completed', outcome: 'success' },
    { name: 'exec_command', risk: 'low', status: 'completed', outcome: 'success' }
  ]
  assert.equal(countAppliedChanges(calls), 2)
})

test('Failures, timeouts, disconnects and unknown results need attention', () => {
  assert.equal(callNeedsAttention({ name: 'exec_command', status: 'failed' }), true)
  assert.equal(
    callNeedsAttention({ name: 'exec_command', status: 'completed', outcome: 'timeout' }),
    true
  )
  assert.equal(
    callNeedsAttention({ name: 'exec_command', status: 'completed', outcome: 'connection_lost' }),
    true
  )
  assert.equal(
    callNeedsAttention({ name: 'exec_command', status: 'completed', outcome: 'unknown' }),
    true
  )
  assert.equal(
    callNeedsAttention({ name: 'exec_command', status: 'completed', resultUnknown: true }),
    true
  )
  assert.equal(callNeedsAttention({ name: 'exec_command', status: 'completed', timedOut: true }), true)
  assert.equal(
    callNeedsAttention({ name: 'exec_command', status: 'completed', outcome: 'success' }),
    false
  )
  // A diagnostic non-zero exit is a normal recorded result, not a hidden failure item.
  assert.equal(
    callNeedsAttention({ name: 'exec_command', status: 'completed', outcome: 'non_zero_exit' }),
    false
  )
})

test('Execution summary counts checks, modifications and attention items', () => {
  const summary = summarizeExecution([
    { name: 'read_file', risk: 'low', status: 'completed', outcome: 'success' },
    { name: 'exec_command', risk: 'low', status: 'completed', outcome: 'non_zero_exit' },
    { name: 'write_file', risk: 'low', status: 'completed', outcome: 'written' },
    { name: 'exec_command', risk: 'medium', status: 'completed', outcome: 'connection_lost' }
  ])
  assert.equal(summary.total, 4)
  assert.equal(summary.checks, 2)
  assert.equal(summary.modifications, 2)
  assert.equal(summary.attention.length, 1)
  assert.equal(summary.attention[0].outcome, 'connection_lost')
})
