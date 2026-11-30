import { useState } from 'react';
import { Button } from '@archer/ui';
import { downloadBlob } from '../../../lib/download';

/** 只有用户主动点击才请求附件，失败时保留原入口并展示服务端原因。 */
export function WorkspaceDownload({
  path,
  onDownload,
  label,
}: {
  path: string;
  onDownload(path: string): Promise<Blob>;
  label?: string;
}) {
  const [downloading, setDownloading] = useState(false);
  const [error, setError] = useState('');
  const filename = path.split('/').at(-1)!;

  async function download() {
    setDownloading(true);
    setError('');
    try {
      downloadBlob(filename, await onDownload(path));
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : '无法下载该文件');
    } finally {
      setDownloading(false);
    }
  }

  return (
    <>
      <Button
        variant="link"
        size="sm"
        title={path}
        disabled={downloading}
        onClick={() => void download()}
      >
        {downloading ? '下载中…' : label || `下载 ${filename}`}
      </Button>
      {error && <span role="alert"> 下载失败：{error}</span>}
    </>
  );
}
