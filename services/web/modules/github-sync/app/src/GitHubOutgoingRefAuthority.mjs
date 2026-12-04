// @ts-check
import { z } from 'zod'

export const outgoingRefAuthority = z.strictObject({
  ownerId: z.string().regex(/^[0-9a-f]{24}$/),
  ownershipRevision: z.uuid().nullable(),
  connectionGeneration: z.uuid(),
  installationId: z.number().int().positive(),
})

/** @typedef {z.infer<typeof outgoingRefAuthority>} OutgoingRefAuthority */
