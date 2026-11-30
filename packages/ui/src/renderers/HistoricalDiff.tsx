/** 两侧历史原文共用现成差异渲染；组件不读取磁盘，也不修改审阅事实。 */
import { useMemo } from 'react';
import { MultiFileDiff, File } from '@pierre/diffs/react';
import {
  CodeBlock,
  CodeBlockHeader,
  CodeBlockTitle,
  CodeBlockActions,
  CodeBlockCopyButton,
} from './CodeBlock.js';
import { DIFF_VIEW_CSS } from './diff-theme.js';

// 单列按原始行号投影增删，长行只在显示时折叠到可用宽度。
const options = {
  diffStyle: 'unified',
  overflow: 'wrap',
  diffIndicators: 'classic',
  disableFileHeader: true,
  unsafeCSS: DIFF_VIEW_CSS,
} as const;

export function HistoricalDiff({
  before,
  after,
  path = 'file.txt',
  presentation = 'card',
}: {
  before?: string;
  after: string;
  path?: string;
  presentation?: 'card' | 'file';
}) {
  // 文件对象保持稳定，避免无关重绘触发重新解析；路径用于语法识别。
  const oldFile = useMemo(() => ({ name: path, contents: before ?? '' }), [path, before]);
  const newFile = useMemo(() => ({ name: path, contents: after }), [path, after]);
  const body =
    before === undefined ? (
      <File file={newFile} options={options} />
    ) : before === after ? (
      <p className="ui-diff-empty">内容没有变化</p>
    ) : (
      <MultiFileDiff oldFile={oldFile} newFile={newFile} options={options} />
    );
  // 文件工作台已提供路径与复制入口，正文沿用相同的差异布局与渲染选项。
  return (
    <div className="ui-diff">
      {presentation === 'file' ? (
        body
      ) : (
        <CodeBlock>
          <CodeBlockHeader>
            <CodeBlockTitle>{path}</CodeBlockTitle>
            <CodeBlockActions>
              <CodeBlockCopyButton value={after} />
            </CodeBlockActions>
          </CodeBlockHeader>
          {body}
        </CodeBlock>
      )}
    </div>
  );
}
