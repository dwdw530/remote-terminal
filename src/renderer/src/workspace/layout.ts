export type SplitDirection = 'horizontal' | 'vertical'

export interface LeafNode {
  kind: 'leaf'
  paneId: string
}

export interface SplitNode {
  kind: 'split'
  id: string
  direction: SplitDirection
  ratio: number
  first: LayoutNode
  second: LayoutNode
}

export type LayoutNode = LeafNode | SplitNode

export interface PaneMeta {
  paneId: string
  sessionId: string
  title: string
}

export interface WorkspaceTab {
  tabId: string
  title: string
  root: LayoutNode
  activePaneId: string
}

export function splitLayoutNode(
  node: LayoutNode,
  targetPaneId: string,
  newPaneId: string,
  direction: SplitDirection,
  splitId: string
): LayoutNode {
  if (node.kind === 'leaf') {
    if (node.paneId !== targetPaneId) return node
    return {
      kind: 'split',
      id: splitId,
      direction,
      ratio: 0.5,
      first: node,
      second: { kind: 'leaf', paneId: newPaneId }
    }
  }
  const first = splitLayoutNode(node.first, targetPaneId, newPaneId, direction, splitId)
  if (first !== node.first) return { ...node, first }
  const second = splitLayoutNode(node.second, targetPaneId, newPaneId, direction, splitId)
  if (second !== node.second) return { ...node, second }
  return node
}

export function removeLayoutPane(node: LayoutNode, targetPaneId: string): LayoutNode | null {
  if (node.kind === 'leaf') {
    return node.paneId === targetPaneId ? null : node
  }
  const first = removeLayoutPane(node.first, targetPaneId)
  const second = removeLayoutPane(node.second, targetPaneId)
  if (!first && !second) return null
  if (!first) return second
  if (!second) return first
  if (first === node.first && second === node.second) return node
  return { ...node, first, second }
}

export function updateSplitRatio(node: LayoutNode, splitId: string, ratio: number): LayoutNode {
  if (node.kind === 'leaf') return node
  const clamped = Math.max(0.15, Math.min(0.85, ratio))
  if (node.id === splitId) {
    return { ...node, ratio: clamped }
  }
  const first = updateSplitRatio(node.first, splitId, clamped)
  if (first !== node.first) return { ...node, first }
  const second = updateSplitRatio(node.second, splitId, clamped)
  if (second !== node.second) return { ...node, second }
  return node
}

export function collectPaneIds(node: LayoutNode): string[] {
  if (node.kind === 'leaf') return [node.paneId]
  return [...collectPaneIds(node.first), ...collectPaneIds(node.second)]
}
