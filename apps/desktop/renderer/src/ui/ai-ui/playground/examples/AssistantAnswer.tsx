import { Button } from '@archer/ui';
import { FinalAnswer } from '../../conversation/Content';

// 同一条答复覆盖长段落、标题、表格、行内标识和单行日志，便于对照阅读节奏。
const answerText = [
  '## 文件整理完成',
  '',
  '已按月份整理 24 份资料，并核对每个文件在新目录中都有对应记录。两份同名文件需要人工判断是否重复，已在整理清单中标出，可以按原路径逐一检查。',
  '',
  '### 整理结果',
  '',
  '| 项目 | 结果 |',
  '| --- | --- |',
  '| 已归档 | 24 份 |',
  '| 待确认 | 2 份同名文件 |',
  '',
  '```',
  '归档校验通过：24 份文件均可读取。',
  '```',
  '',
  '待确认项已列在 `整理清单.md`。',
].join('\n');

/** 与正式答复共用 Markdown 阅读器，示例操作仅存在本地。 */
export default function Example() {
  return (
    <div className="ai-component-demo">
      <FinalAnswer
        text={answerText}
        results={<p>整理清单包含原路径和归档位置。</p>}
        actions={
          <Button variant="secondary" disabled>
            示例结果入口
          </Button>
        }
      />
    </div>
  );
}
