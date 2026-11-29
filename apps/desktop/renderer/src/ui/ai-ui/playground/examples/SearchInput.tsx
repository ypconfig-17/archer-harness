import { useState } from 'react';
import { SearchInput } from '@archer/ui';

export default function Example({ state = 'default' }: { state?: string }) {
  const [value, setValue] = useState(state === 'filled' ? 'README' : '');
  return (
    <SearchInput
      aria-label="搜索工作区文件"
      placeholder="搜索文件名…"
      value={value}
      onChange={(event) => setValue(event.target.value)}
      onClear={() => setValue('')}
      disabled={state === 'disabled'}
    />
  );
}
