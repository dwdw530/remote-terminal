import test from 'node:test'
import assert from 'node:assert/strict'
import { filterQuickFindItems } from './quickFind.ts'
import { APP_ACTIONS, HOME_ACTIONS, actionSearchText } from './appActions.ts'

const items = [
  {
    id: 'pane:1',
    kind: 'pane',
    title: '生产机',
    subtitle: '分组 A · 标签 1 · 窗格 1',
    searchText: '生产机 prod.example.com 分组 A 标签 1 窗格 1'
  },
  {
    id: 'pane:2',
    kind: 'pane',
    title: '生产机',
    subtitle: '分组 B · 标签 2 · 窗格 2',
    searchText: '生产机 prod2.example.com 分组 B 标签 2 窗格 2'
  },
  {
    id: 'session:1',
    kind: 'session',
    title: '测试机',
    subtitle: 'root@test.example.com:22',
    searchText: '测试机 test.example.com root ssh'
  },
  {
    id: 'action:quick-find',
    kind: 'action',
    title: '快速查找',
    subtitle: 'Ctrl+Shift+P · 全局',
    searchText: 'quick-find 快速查找 Quick find Ctrl+Shift+P global 全局'
  },
  {
    id: 'command:1',
    kind: 'command',
    title: '查看磁盘',
    subtitle: 'df -h',
    searchText: '查看磁盘 df -h'
  }
]

test('all category excludes quick commands until the command category is chosen', () => {
  const all = filterQuickFindItems(items, '', 'all')
  assert.equal(all.some((item) => item.kind === 'command'), false)
  assert.equal(all.length, 4)
  const commands = filterQuickFindItems(items, '', 'commands')
  assert.deepEqual(commands.map((item) => item.id), ['command:1'])
})

test('Chinese and English queries both match actions and panes', () => {
  assert.deepEqual(
    filterQuickFindItems(items, '快速', 'all').map((item) => item.id),
    ['action:quick-find']
  )
  assert.deepEqual(
    filterQuickFindItems(items, 'quick find', 'all').map((item) => item.id),
    ['action:quick-find']
  )
  assert.deepEqual(
    filterQuickFindItems(items, '测试机', 'all').map((item) => item.id),
    ['session:1']
  )
})

test('duplicate host names stay distinct by subtitle/tab/pane text', () => {
  const results = filterQuickFindItems(items, '生产机', 'panes')
  assert.deepEqual(results.map((item) => item.id), ['pane:1', 'pane:2'])
  const second = filterQuickFindItems(items, '分组 B', 'panes')
  assert.deepEqual(second.map((item) => item.id), ['pane:2'])
})

test('multi-token queries require all tokens and empty/no-match results are stable', () => {
  assert.deepEqual(
    filterQuickFindItems(items, '生产机 分组 A', 'all').map((item) => item.id),
    ['pane:1']
  )
  assert.deepEqual(filterQuickFindItems(items, '不存在的关键词', 'all'), [])
  assert.deepEqual(filterQuickFindItems(items, 'df -h', 'all'), [])
  assert.deepEqual(
    filterQuickFindItems(items, 'df -h', 'commands').map((item) => item.id),
    ['command:1']
  )
})

test('app action list keeps the original seven home hints and exposes bilingual search text', () => {
  assert.equal(HOME_ACTIONS.length, 7)
  assert.deepEqual(
    HOME_ACTIONS.map((action) => action.keys),
    [
      'Ctrl+Shift+D',
      'Ctrl+Shift+E',
      'Ctrl+Shift+F',
      'Ctrl+Shift+A',
      'Ctrl+Shift+C / V',
      'Ctrl+Tab',
      'Ctrl+Shift+W'
    ]
  )
  assert.ok(APP_ACTIONS.some((action) => action.id === 'quick-find' && action.keys === 'Ctrl+Shift+P'))
  const copyPaste = APP_ACTIONS.find((action) => action.id === 'copy-paste')
  assert.ok(copyPaste)
  const text = actionSearchText(copyPaste)
  assert.ok(text.includes('Ctrl+C 有选区时复制'))
  assert.ok(text.includes('Ctrl+C copies when text is selected'))
  assert.ok(APP_ACTIONS.every((action) => actionSearchText(action).length > 10))
})
