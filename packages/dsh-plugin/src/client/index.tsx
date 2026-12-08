import type { Context } from '@deepseek-ai/cordis'
import '@deepseek-ai/dsh-client-ui-conversation/client'
import '@deepseek-ai/dsh-client-ui-renderer/client'
import '@deepseek-ai/dsh-client-ui-session/client'
import '@deepseek-ai/dsh-client-ui-sidebar-right/client'
import { MemoryChipIcon } from './icons'
import { MemoryCapControl } from './MemoryCapControl'
import { MemoryHeaderButton } from './MemoryHeaderButton'
import { MemoryInspector, MemoryTabTitle } from './MemoryInspector'
import { UsageCachePill } from './UsageCachePill'

export const inject = ['slots', 'sidebarRightTabs', 'sidebarRight']

export function apply(ctx: Context): void {
  const openInspector = () => {
    ctx.sidebarRight.openTab('morphize-memory')
  }

  ctx.effect(
    () =>
      ctx.sidebarRightTabs.register({
        id: '@morphize/dsh',
        kind: 'morphize-memory',
        priority: 'extension',
        title: () => 'Context',
        guide: [
          {
            id: 'morphize-memory',
            order: 40,
            icon: MemoryChipIcon,
            title: () => 'Morphize Context',
            description: () => '查看活跃上下文、Mind 认知帧与图谱、Inbox 观测流、历史归档与原始投影上下文',
          },
        ],
      }),
    'morphize: right sidebar tab type',
  )

  ctx.effect(
    () =>
      ctx.slots.inject('conversation.input.right', () =>
        ctx.slots.register(
          {
            name: 'conversation.input.right',
            id: 'morphize-memory-cap',
            order: 10,
            inject: () => ({ openInspector }),
          },
          MemoryCapControl,
        ),
      ),
    'morphize: composer memory cap slot',
  )

  ctx.effect(
    () =>
      ctx.slots.inject('conversation.session.header.utilities', () =>
        ctx.slots.register(
          {
            name: 'conversation.session.header.utilities',
            id: 'morphize-memory-inspector',
            order: 20,
            inject: () => ({ openInspector }),
          },
          MemoryHeaderButton,
        ),
      ),
    'morphize: header memory inspector button',
  )

  ctx.effect(
    () =>
      ctx.slots.inject('sidebar.right.pane.tab', () =>
        ctx.slots.register(
          {
            name: 'sidebar.right.pane.tab',
            key: '@morphize/dsh',
          },
          MemoryInspector,
        ),
      ),
    'morphize: right sidebar memory body',
  )

  ctx.effect(
    () =>
      ctx.slots.inject('sidebar.right.pane.tab.title', () =>
        ctx.slots.register(
          {
            name: 'sidebar.right.pane.tab.title',
            key: '@morphize/dsh',
          },
          MemoryTabTitle,
        ),
      ),
    'morphize: right sidebar memory title',
  )

  ctx.effect(
    () =>
      ctx.slots.inject('conversation.composer.dock', () =>
        ctx.slots.register(
          {
            name: 'conversation.composer.dock',
            id: 'usage',
            order: 1,
            priority: -10,
          },
          UsageCachePill,
        ),
      ),
    'morphize: usage & cache hit dialog',
  )
}
