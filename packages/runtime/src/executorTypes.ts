export type OpStatus = 'PREPARED' | 'RUNNING' | 'SUCCEEDED' | 'FAILED' | 'CANCELLED' | 'UNKNOWN';
export type ToolKind = 'list_files' | 'read_file' | 'search_code' | 'apply_patch' | 'run_command' | 'get_diff' | 'hash_files' | 'verify';
export interface WorkspaceBinding { tenantId: string; runId: string; workspaceId: string; epoch: number }
export interface OperationRequest { binding: WorkspaceBinding; operationId: string; expectedRevision: number; toolKind: ToolKind; args: unknown; deadlineMs: number }
export interface Operation { operationId: string; status: OpStatus; afterRevision?: number; beforeSha256?: string; afterSha256?: string; result?: unknown; receiptRef?: string; error?: { code: string; message: string } }
export interface Executor {
  prepareWorkspace(b: WorkspaceBinding, sourceId: string, profileId: string): Promise<{ revision: number; baselineSha256: string }>;
  startOperation(r: OperationRequest): Promise<Operation>;
  inspectOperation(b: WorkspaceBinding, operationId: string): Promise<Operation | null>;
  cancelOperation(b: WorkspaceBinding, operationId: string): Promise<Operation>;
  readArtifact(b: WorkspaceBinding, ref: string): Promise<Uint8Array>;
  releaseWorkspace(b: WorkspaceBinding): Promise<void>;
}
