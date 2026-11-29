/** 工作区文件树与源文件只读查询；结果不进入会话事实。 */
import { useQuery } from '@tanstack/react-query';
import type { WorkspaceFileContent, WorkspaceTree } from '@archer/contracts';
import { client } from '../lib/api';

export function useWorkspaceTree(agentId: string) {
  return useQuery<WorkspaceTree>({
    queryKey: ['workspace-tree', agentId],
    queryFn: () => client.workspaceTree(agentId),
    staleTime: 10_000,
    refetchOnWindowFocus: false,
  });
}

export function useWorkspaceFile(agentId: string, path?: string) {
  return useQuery<WorkspaceFileContent>({
    queryKey: ['workspace-file', agentId, path],
    queryFn: () => client.workspaceFile(agentId, path!),
    enabled: Boolean(path),
    staleTime: 5_000,
    refetchOnWindowFocus: false,
  });
}
