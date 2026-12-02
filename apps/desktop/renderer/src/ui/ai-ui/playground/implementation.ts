import type { CatalogEntry } from './catalog';

// 直接读取组件实现，避免把示例代码误标成组件源码。
const sourceFiles = import.meta.glob('../../../../../../../packages/ui/src/**/*.{ts,tsx}', {
  eager: true,
  query: '?raw',
  import: 'default',
}) as Record<string, string>;

const upstreamRevision = 'e62c9435fff729a175f38983dee73b2cb4f6a069';
const upstreamFiles: Record<string, string> = {
  'ai/Trace.tsx': 'trace.tsx',
  'primitives/Surface.tsx': 'button.tsx',
  'primitives/Input.tsx': 'input.tsx',
  'primitives/Card.tsx': 'card.tsx',
  'primitives/Sidebar.tsx': 'sidebar.tsx',
  'primitives/Sheet.tsx': 'sheet.tsx',
  'primitives/Skeleton.tsx': 'skeleton.tsx',
  'primitives/Separator.tsx': 'separator.tsx',
  'primitives/Item.tsx': 'item.tsx',
  'primitives/Resizable.tsx': 'resizable.tsx',
  'primitives/RadioGroup.tsx': 'radio-group.tsx',
  'primitives/Label.tsx': 'label.tsx',
  'primitives/ScrollArea.tsx': 'scroll-area.tsx',
  'primitives/Collapsible.tsx': 'collapsible.tsx',
  'primitives/Select.tsx': 'select.tsx',
  'primitives/DropdownMenu.tsx': 'dropdown-menu.tsx',
  'primitives/InputGroup.tsx': 'input-group.tsx',
};
// 独立 registry 条目按各自来源记录，不将 AI Elements 归入 shadcn 的 MIT 源码。
const registrySources: Record<string, string> = {
  'ai/PromptInput.tsx': 'https://registry.ai-sdk.dev/prompt-input.json',
  'renderers/CodeBlock.tsx': 'https://ui.shadcn.com/r/styles/base-nova/code-block.json',
};
const groups = [
  [
    'ai/elements.tsx',
    ['AgentTurn', 'MessageHeader', 'ProgressParagraph', 'ActivityGroup', 'Plan', 'InteractionCard'],
  ],
  ['ai/ConversationViewport.tsx', ['ConversationViewport']],
  [
    'ai/conversation.tsx',
    ['TurnSummary', 'AssistantAnswer', 'InteractionRecord', 'ExecutionNotice'],
  ],
  ['primitives/Record.tsx', ['RecordDisclosure', 'RecordRow']],
  [
    'primitives/Surface.tsx',
    ['Button', 'FloatingSurface', 'DialogHeader', 'DialogActions', 'FormField'],
  ],
  ['primitives/ConfirmDialog.tsx', ['ConfirmDialog']],
  ['primitives/Icon.tsx', ['Icon']],
  [
    'primitives/Select.tsx',
    [
      'Select',
      'SelectContent',
      'SelectGroup',
      'SelectItem',
      'SelectLabel',
      'SelectScrollDownButton',
      'SelectScrollUpButton',
      'SelectSeparator',
      'SelectTrigger',
      'SelectValue',
    ],
  ],
  ['primitives/NativeSelect.tsx', ['NativeSelect']],
  [
    'primitives/DropdownMenu.tsx',
    [
      'DropdownMenu',
      'DropdownMenuCheckboxItem',
      'DropdownMenuContent',
      'DropdownMenuGroup',
      'DropdownMenuItem',
      'DropdownMenuLabel',
      'DropdownMenuPortal',
      'DropdownMenuRadioGroup',
      'DropdownMenuRadioItem',
      'DropdownMenuSeparator',
      'DropdownMenuShortcut',
      'DropdownMenuSub',
      'DropdownMenuSubContent',
      'DropdownMenuSubTrigger',
      'DropdownMenuTrigger',
    ],
  ],
  ['primitives/SegmentedControl.tsx', ['SegmentedControl']],
  ['primitives/Input.tsx', ['Input']],
  ['primitives/SearchInput.tsx', ['SearchInput']],
  [
    'primitives/InputGroup.tsx',
    [
      'InputGroup',
      'InputGroupAddon',
      'InputGroupButton',
      'InputGroupInput',
      'InputGroupText',
      'InputGroupTextarea',
    ],
  ],
  [
    'ai/PromptInput.tsx',
    [
      'PromptInput',
      'PromptInputActionAddAttachments',
      'PromptInputActionMenu',
      'PromptInputActionMenuContent',
      'PromptInputActionMenuItem',
      'PromptInputActionMenuTrigger',
      'PromptInputAttachment',
      'PromptInputAttachments',
      'PromptInputBody',
      'PromptInputButton',
      'PromptInputFooter',
      'PromptInputHeader',
      'PromptInputSubmit',
      'PromptInputTextarea',
      'PromptInputTools',
      'usePromptInputAttachments',
    ],
  ],
  ['primitives/Textarea.tsx', ['Textarea']],
  ['primitives/Switch.tsx', ['Switch']],
  ['primitives/Tabs.tsx', ['Tabs']],
  ['primitives/Progress.tsx', ['Progress']],
  ['primitives/Tooltip.tsx', ['Tooltip']],
  ['ai/Spinner.tsx', ['Spinner']],
  [
    'primitives/Card.tsx',
    [
      'Card',
      'CardHeader',
      'CardTitle',
      'CardDescription',
      'CardAction',
      'CardContent',
      'CardFooter',
    ],
  ],
  ['primitives/Dialog.tsx', ['Dialog']],
  ['primitives/Popover.tsx', ['Popover']],
  ['primitives/Collapsible.tsx', ['Collapsible', 'CollapsibleTrigger', 'CollapsibleContent']],
  [
    'ai/Trace.tsx',
    [
      'Trace',
      'TraceLine',
      'TraceIcon',
      'TraceTitle',
      'TraceDescription',
      'TraceAction',
      'TraceCollapsible',
      'TraceCollapsibleTrigger',
      'TraceCollapsibleContent',
    ],
  ],
  ['ai/Tool.tsx', ['Tool', 'Reasoning']],
  ['ai/FileTree.tsx', ['FileTree']],
  [
    'renderers/CodeBlock.tsx',
    [
      'CodeBlock',
      'CodeBlockHeader',
      'CodeBlockTitle',
      'CodeBlockActions',
      'CodeBlockCopyButton',
      'CodeBlockContent',
      'CodeBlockLine',
      'CodeBlockFooter',
    ],
  ],
  ['renderers/CodeSnippet.tsx', ['CodeSnippet']],
  ['renderers/HistoricalDiff.tsx', ['HistoricalDiff']],
  [
    'primitives/Sidebar.tsx',
    [
      'Sidebar',
      'SidebarContent',
      'SidebarFooter',
      'SidebarGroup',
      'SidebarGroupAction',
      'SidebarGroupContent',
      'SidebarGroupLabel',
      'SidebarHeader',
      'SidebarInset',
      'SidebarMenu',
      'SidebarMenuAction',
      'SidebarMenuBadge',
      'SidebarMenuButton',
      'SidebarMenuItem',
      'SidebarMenuSub',
      'SidebarMenuSubButton',
      'SidebarMenuSubItem',
      'SidebarProvider',
      'SidebarTrigger',
      'useSidebar',
    ],
  ],
  [
    'primitives/Resizable.tsx',
    ['ResizableHandle', 'ResizablePanel', 'ResizablePanelGroup', 'usePanelRef'],
  ],
  ['primitives/ScrollArea.tsx', ['ScrollArea']],
  ['primitives/Field.tsx', ['Field', 'FieldLabel', 'FieldDescription', 'FieldError', 'FieldGroup']],
  ['ai/Message.tsx', ['Message', 'MessageActions', 'MessageAction']],
  ['ai/Sources.tsx', ['Sources', 'Source']],
  ['ai/InlineCitation.tsx', ['InlineCitation']],
  ['ai/Suggestion.tsx', ['Suggestions', 'Suggestion']],
  ['ai/StackTrace.tsx', ['StackTrace']],
  ['ai/TestResults.tsx', ['TestResults']],
  ['ai/ExecutionPatterns.tsx', ['Task', 'Confirmation', 'Terminal']],
  ['ai/Plan.tsx', ['PlanSteps']],
  ['ai/PlanHistory.tsx', ['PlanHistory']],
  ['primitives/RadioGroup.tsx', ['RadioGroup', 'RadioGroupItem']],
  ['primitives/Label.tsx', ['Label']],
  [
    'primitives/Item.tsx',
    [
      'Item',
      'ItemActions',
      'ItemContent',
      'ItemDescription',
      'ItemFooter',
      'ItemGroup',
      'ItemHeader',
      'ItemMedia',
      'ItemSeparator',
      'ItemTitle',
    ],
  ],
  ['primitives/Checkbox.tsx', ['Checkbox']],
] as const;

/** 来源描述以实际文件为单位；组合场景不冒充可导出的组件。 */
export function implementationFor(entry: CatalogEntry) {
  const group = groups.find(([, names]) => (names as readonly string[]).includes(entry.name));
  if (!group) return undefined;
  const [path] = group;
  const source = Object.entries(sourceFiles).find(([file]) => file.endsWith(`/src/${path}`))?.[1];
  const upstreamFile = upstreamFiles[path];
  const registrySource = registrySources[path];
  const adapted = Boolean(upstreamFile) || Boolean(registrySource);
  return {
    path: `packages/ui/src/${path}`,
    source,
    origin: adapted ? '官方源码改编' : 'Archer 本地实现',
    explanation: adapted
      ? '该文件包含上游源码改编及 Archer 定制；保留来源与各自许可，具体改动见 THIRD_PARTY.md。'
      : '由 Archer 维护的实现或业务组合，不标记为官方源码复制。参考范围见 THIRD_PARTY.md。',
    upstream:
      registrySource ??
      (upstreamFile
        ? `https://github.com/shadcn-ui/ui/blob/${upstreamRevision}/apps/v4/registry/bases/base/ui/${upstreamFile}`
        : undefined),
  };
}
