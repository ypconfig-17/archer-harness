import { useRef, type ComponentPropsWithoutRef } from 'react';
import { Icon } from './Icon.js';
import { InputGroup, InputGroupAddon, InputGroupButton, InputGroupInput } from './InputGroup.js';

/** 搜索复用输入组的结构，查询值和过滤逻辑始终由宿主管理。 */
export function SearchInput({
  className,
  onClear,
  value,
  ...inputProps
}: Omit<ComponentPropsWithoutRef<'input'>, 'type' | 'value' | 'defaultValue'> & {
  'aria-label': string;
  value: string;
  onClear?: () => void;
}) {
  const input = useRef<HTMLInputElement>(null);

  return (
    <InputGroup
      data-variant="search"
      className={className}
      onClick={(event) => {
        // 保留原搜索外壳的点击热区，内部清空按钮仍处理自己的点击。
        if (event.target === event.currentTarget) input.current?.focus();
      }}
    >
      <InputGroupAddon>
        <Icon name="search" size="sm" />
      </InputGroupAddon>
      <InputGroupInput ref={input} type="search" value={value} {...inputProps} />
      {onClear && value && (
        <InputGroupAddon align="inline-end">
          <InputGroupButton
            aria-label="清空搜索"
            size="icon-xs"
            disabled={inputProps.disabled || inputProps.readOnly}
            onClick={() => {
              onClear();
              input.current?.focus();
            }}
          >
            <Icon name="x" size="xs" />
          </InputGroupButton>
        </InputGroupAddon>
      )}
    </InputGroup>
  );
}
