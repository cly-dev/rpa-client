import type { WorkflowFileReference } from './types.ts'

export const WORKFLOW_FILE_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

export function isWorkflowFile(value: unknown): value is WorkflowFileReference {
  return typeof value === 'object' && value !== null && 'kind' in value && value.kind === 'workflow-file'
    && 'fileId' in value && typeof value.fileId === 'string' && WORKFLOW_FILE_ID.test(value.fileId)
}
