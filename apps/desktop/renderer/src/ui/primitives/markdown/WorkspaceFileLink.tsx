import { useState } from 'react';
import { ApiError } from '@archer/client';
import { Button, Icon } from '@archer/ui';
import { downloadBlob } from '../../../lib/download';

/** 本机文档点击主入口打开原文件。保存副本始终由独立点击触发。 */
export function WorkspaceFileLink({
  path,
  onOpen,
  onDownload,
  label,
}: {
  path: string;
  onOpen?(path: string): Promise<void>;
  onDownload(path: string): Promise<Blob>;
  label?: string;
}) {
  const [pending, setPending] = useState(false);
  const [error, setError] = useState('');
  const filename = path.split('/').at(-1)!;

  async function run(operation: '打开' | '下载', action: () => Promise<void>) {
    setPending(true);
    setError('');
    try {
      await action();
    } catch (cause) {
      // 文件缺失会带领域错误码。无错误码的 404 表示下载接口未能处理请求，提示用户重启或更新服务。
      const missingRoute =
        operation === '下载' &&
        cause instanceof ApiError &&
        cause.status === 404 &&
        cause.code === undefined;
      const message = missingRoute
        ? '当前服务的下载接口不可用。请退出并重启 Archer，独立部署时请更新并重启后端。'
        : cause instanceof Error
          ? cause.message
          : '无法处理该文件。';
      setError(`${operation}失败：${message}`);
    } finally {
      setPending(false);
    }
  }

  const download = () => run('下载', async () => downloadBlob(filename, await onDownload(path)));

  return (
    <>
      <Button
        variant="link"
        size="sm"
        title={path}
        aria-label={onOpen ? `打开 ${path}` : undefined}
        aria-busy={pending}
        disabled={pending}
        onClick={onOpen ? () => void run('打开', () => onOpen(path)) : () => void download()}
      >
        {onOpen ? path : label || `下载 ${filename}`}
      </Button>
      {onOpen && (
        <Button
          variant="ghost"
          size="icon-xs"
          title="下载副本"
          aria-label={`下载 ${filename} 的副本`}
          disabled={pending}
          onClick={() => void download()}
        >
          <Icon name="arrow-down" size="xs" />
        </Button>
      )}
      {error && <span role="alert"> {error}</span>}
    </>
  );
}
