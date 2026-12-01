import { z } from 'zod'

export const legacyBindingSelection = z.strictObject({
  linkId: z.string().regex(/^[0-9a-f]{24}$/),
  expectedRevision: z.uuid().nullable(),
  repoFullName: z.string().min(1).max(140),
  defaultBranchName: z.string().min(1).max(255),
  lastSyncCommit: z.string().regex(/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/),
})
