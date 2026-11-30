/** 业务只组合官方 Code Block 原语与高亮 hook，不另行实现外壳、复制和行布局。 */
import {
  CodeBlock,
  CodeBlockHeader,
  CodeBlockTitle,
  CodeBlockActions,
  CodeBlockCopyButton,
  CodeBlockContent,
  CodeBlockLine,
} from './CodeBlock.js';
import { useHighlightedCode } from './use-highlighted-code.js';

export interface CodeLine {
  text: string;
  kind?: 'added' | 'removed';
  number?: number;
}

export function CodeSnippet({
  title,
  text,
  lines,
  lineNumbers = false,
  wrap = false,
  presentation = 'card',
  focusLines,
}: {
  title: string;
  text?: string;
  lines?: readonly CodeLine[];
  lineNumbers?: boolean;
  wrap?: boolean;
  presentation?: 'card' | 'file';
  focusLines?: { start: number; end: number };
}) {
  const content = text ?? lines?.map((line) => line.text).join('\n') ?? '';
  const extension = title.split('.').at(-1)?.toLowerCase() ?? '';
  const language =
    ({ ts: 'typescript', js: 'javascript', md: 'markdown', sh: 'bash' } as Record<string, string>)[
      extension
    ] ?? extension;
  const highlighted = useHighlightedCode(content, language);
  const firstLine = lines?.[0]?.number ?? 1;
  const body = (
    <CodeBlockContent lineNumbers={lineNumbers} wrap={wrap} startLine={firstLine}>
      {highlighted.map((line, index) => {
        const number = firstLine + index;
        // 高亮仅覆盖实际存在的行，由宿主传入读取范围。
        const focused = focusLines && number >= focusLines.start && number <= focusLines.end;
        return (
          <CodeBlockLine
            key={index}
            variant={lines?.[index]?.kind ?? (focused ? 'highlighted' : 'default')}
          >
            {line}
          </CodeBlockLine>
        );
      })}
    </CodeBlockContent>
  );
  // 文件阅读器负责外层路径与操作，源码直接使用同一套高亮和行布局。
  if (presentation === 'file') return body;

  return (
    <CodeBlock>
      <CodeBlockHeader>
        <CodeBlockTitle title={title}>{title}</CodeBlockTitle>
        <CodeBlockActions>
          <CodeBlockCopyButton value={content} />
        </CodeBlockActions>
      </CodeBlockHeader>
      {body}
    </CodeBlock>
  );
}
