import { useRef, useState, type ReactNode } from 'react';
import type { AuthorizationConfirmation } from '../../lib/authorization';
import { FullAccessDialog } from './FullAccessDialog';
import {
  modelKey,
  selectedModel,
  selectedReasoning,
  REASONING_LABELS,
} from '../../lib/model-selection';
import { useQuery } from '@tanstack/react-query';
import { client } from '../../lib/api';
import { useHealth } from '../../hooks/use-runtime';
import type { CommandMode, ReasoningLevel } from '@archer/contracts';
import { usePreferences } from '../../store/preferences';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuTrigger,
  Icon,
  type IconName,
  Select,
  SelectContent,
  SelectGroup,
  SelectItem,
  SelectLabel,
  SelectTrigger,
  SelectValue,
} from '@archer/ui';
export function useModelSettings() {
  return useQuery({
    queryKey: ['model-settings'],
    queryFn: () => client.modelSettings(),
    retry: false,
    staleTime: 10000,
  });
}
export function ComposerControls({
  disabled = false,
  workspace,
  commandMode,
  onCommandModeChange,
  shellDisabled = false,
  authorizationTarget,
  leading,
  trailing,
}: {
  commandMode: CommandMode | 'disabled';
  onCommandModeChange(mode: CommandMode, confirmation?: AuthorizationConfirmation | null): void;
  authorizationTarget?: AuthorizationConfirmation;
  disabled?: boolean;
  workspace?: string;
  shellDisabled?: boolean;
  leading?: ReactNode;
  trailing?: ReactNode;
}) {
  const controls = useRef<HTMLDivElement>(null);
  function closeConfirmation() {
    setConfirmation(null);
    // 等模态卸载和浏览器恢复焦点结束后，再回到可见入口。
    requestAnimationFrame(() =>
      controls.current?.querySelector<HTMLButtonElement>('.command-picker')?.focus(),
    );
  }
  const [confirmation, setConfirmation] = useState<{
    target: AuthorizationConfirmation | null;
  } | null>(null);
  const prefs = usePreferences();
  const settings = useModelSettings();
  // 用执行服务声明的模式展示状态，连接远程服务时也以服务端为准。
  const sandboxed = useHealth().data?.shellSandbox === 'os';
  const models = settings.data?.models ?? [];
  const chosen = selectedModel(prefs.model, settings.data);
  const reasoning = chosen ? selectedReasoning(chosen, prefs.reasoningByModel) : 'off';
  const current = models.some((m) => JSON.stringify([m.provider, m.id]) === prefs.model)
    ? prefs.model
    : '';
  const providers = [...new Set(models.map((model) => model.provider))];
  // 空配置是明确的未就绪状态：选择器不提供凭空的默认模型。
  const defaultModel = settings.isPending
    ? '读取模型…'
    : settings.isError
      ? '模型设置不可用'
      : models.length
        ? '默认模型'
        : '未配置模型';
  const noModels = settings.data !== undefined && models.length === 0;
  // 收起状态由 items 提供名称，无需等浮层挂载后再取值。
  // 默认项用显式哨兵值：空字符串会被 Base UI 视为未选择，文字会落到占位态。
  const modelItems = [
    { value: 'default', label: defaultModel },
    ...models.map((model) => ({
      value: JSON.stringify([model.provider, model.id]),
      label: model.name,
    })),
  ];
  const modelValue = current || 'default';
  const levels = chosen?.reasoningLevels ?? ['off' as const];
  return (
    <div ref={controls} className="composer-controls">
      {confirmation && (
        <FullAccessDialog
          sandboxed={sandboxed}
          target={confirmation.target}
          onClose={closeConfirmation}
          onConfirm={() => {
            const captured = confirmation.target;
            setConfirmation(null);
            onCommandModeChange('full', captured);
          }}
        />
      )}
      <div className="composer-controls-leading">
        {leading}
        <CommandModePicker
          currentTask={Boolean(authorizationTarget)}
          sandboxed={sandboxed}
          workspace={workspace}
          value={commandMode}
          disabled={disabled || shellDisabled}
          onChange={(mode) => {
            if (mode === 'full' && commandMode !== 'full') {
              setConfirmation({ target: authorizationTarget ? { ...authorizationTarget } : null });
            } else {
              onCommandModeChange(mode);
            }
          }}
        />
      </div>
      <div className="composer-controls-trailing">
        <Select
          items={modelItems}
          value={modelValue}
          disabled={disabled || settings.isError || noModels}
          onValueChange={(value) =>
            prefs.setModel(value === 'default' || value == null ? '' : String(value))
          }
        >
          <SelectTrigger
            size="sm"
            className="composer-picker"
            aria-label="选择模型"
            title={modelItems.find((item) => item.value === modelValue)?.label}
          >
            <SelectValue />
          </SelectTrigger>
          <SelectContent
            side="top"
            align="start"
            alignItemWithTrigger={false}
            className="composer-select-content"
          >
            <SelectItem value="default">{defaultModel}</SelectItem>
            {providers.map((provider) => (
              <SelectGroup key={provider}>
                <SelectLabel>{provider}</SelectLabel>
                {models
                  .filter((model) => model.provider === provider)
                  .map((model) => (
                    <SelectItem key={model.id} value={JSON.stringify([provider, model.id])}>
                      {model.name}
                    </SelectItem>
                  ))}
              </SelectGroup>
            ))}
          </SelectContent>
        </Select>
        <Select
          items={levels.map((level) => ({ value: level, label: REASONING_LABELS[level] }))}
          value={reasoning}
          disabled={disabled || !chosen || levels.length <= 1}
          onValueChange={(value) => {
            if (chosen && value != null)
              prefs.setReasoning(modelKey(chosen), String(value) as ReasoningLevel);
          }}
        >
          <SelectTrigger
            size="sm"
            className="composer-picker reasoning-picker"
            aria-label={`推理等级：${REASONING_LABELS[reasoning]}`}
            title={
              chosen && levels.length > 1
                ? '选择后续任务的推理深度。更高等级通常需要更多时间和用量。'
                : '当前模型不支持可调推理等级'
            }
          >
            <span className="composer-control-label">推理：</span>
            <SelectValue />
          </SelectTrigger>
          <SelectContent
            side="top"
            align="start"
            alignItemWithTrigger={false}
            className="composer-select-content"
          >
            {levels.map((level) => (
              <SelectItem key={level} value={level}>
                {REASONING_LABELS[level]}
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
        {trailing}
      </div>
    </div>
  );
}

/** 命令模式是单选菜单，申请免逐条确认仍经过原授权确认流程。 */
function CommandModePicker({
  value,
  disabled,
  onChange,
  workspace,
  currentTask,
  sandboxed,
}: {
  currentTask: boolean;
  sandboxed: boolean;
  workspace?: string;
  value: CommandMode | 'disabled';
  disabled: boolean;
  onChange(value: CommandMode): void;
}) {
  const options = [
    { value: 'ask', icon: 'clock', label: '每次询问', description: '每条命令执行前都确认' },
    { value: 'auto', icon: 'list', label: '自动审批', description: '符合规则的命令自动放行' },
    {
      value: 'full',
      icon: 'shield-outline',
      label: '免逐条确认',
      description: '执行前无需逐条确认',
    },
  ] as const satisfies readonly {
    value: CommandMode;
    icon: IconName;
    label: string;
    description: string;
  }[];
  const label =
    value === 'full'
      ? '命令免逐条确认'
      : (options.find((option) => option.value === value)?.label ?? '命令关闭');
  const afterClose = useRef<(() => void) | null>(null);
  return (
    <DropdownMenu
      onOpenChangeComplete={(open) => {
        if (open) return;
        const confirm = afterClose.current;
        afterClose.current = null;
        confirm?.();
      }}
    >
      <DropdownMenuTrigger
        className={`composer-picker command-picker${value === 'full' ? ' is-danger-mode' : ''}`}
        disabled={disabled}
        aria-label={`${currentTask ? '当前任务命令授权' : '项目命令授权'}：${label}`}
        title={`当前工作区：${workspace ?? '未选择'}`}
      >
        <Icon name="shield-outline" size="sm" />
        {label}
        <Icon name="chevron-down" size="xs" className="cn-select-trigger-icon" />
      </DropdownMenuTrigger>
      <DropdownMenuContent side="top" align="start" sideOffset={6} className="command-mode-menu">
        <DropdownMenuRadioGroup
          aria-label="Shell 命令授权"
          value={value}
          onValueChange={(next: CommandMode) => {
            if (value === next) return;
            // 在选中时捕获授权目标，菜单退场后再交给确认框，避免两个浮层争抢焦点。
            if (next === 'full') afterClose.current = () => onChange(next);
            else onChange(next);
          }}
        >
          {options.map((option) => (
            <DropdownMenuRadioItem
              key={option.value}
              value={option.value}
              label={option.label}
              closeOnClick
              className={option.value === 'full' ? 'command-mode-unrestricted' : undefined}
            >
              <span className="command-mode-icon">
                <Icon name={option.icon} size="sm" />
              </span>
              <span className="command-mode-copy">
                <strong>{option.label}</strong>
                <small>{option.description}</small>
              </span>
            </DropdownMenuRadioItem>
          ))}
        </DropdownMenuRadioGroup>
        <div className="command-mode-scope">
          <p>
            <Icon name="folder-closed" size="xs" />
            {currentTask ? '当前任务及此项目后续任务' : '此项目后续发送的任务'}
          </p>
          {sandboxed && (
            <p>
              <Icon name="shield-outline" size="xs" />
              macOS Shell 沙箱已启用
            </p>
          )}
        </div>
      </DropdownMenuContent>
    </DropdownMenu>
  );
}
