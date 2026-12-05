// @ts-check
import { createHash } from 'node:crypto'
import { z } from 'zod'
import SafePath from '../../../../app/src/Features/Project/SafePath.mjs'
import { gitPathOrder, validTreePath } from './GitHubAppSnapshotReader.mjs'

const maxPaths = 8
const id = z.string().regex(/^[0-9a-f]{24}$/)
const sha = z.string().regex(/^[0-9a-f]{40}$/)
const digest = z.string().regex(/^[0-9a-f]{64}$/)
const version = z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER)
const positive = version.min(1)
const path = z
  .string()
  .min(1)
  .max(1024)
  .refine(
    value =>
      validTreePath(value) &&
      SafePath.isCleanPath(value) &&
      !value.split('/').some(part => SafePath.isBlockedFilename(part)) &&
      !/^\.github(?:\/workflows(?:\/|$)|$)/i.test(value)
  )
const leaf = z.strictObject({
  path,
  type: z.literal('blob'),
  mode: z.literal('100644'),
  sha,
})
const documentTarget = z.strictObject({
  kind: z.literal('document'),
  docId: id,
  version,
  contentHash: sha,
})
const fileTarget = z.strictObject({
  kind: z.literal('file'),
  fileId: id,
  rev: version,
})
const existing = z.discriminatedUnion('kind', [documentTarget, fileTarget])
const vacant = z.strictObject({ kind: z.literal('vacant') })
const deleteStep = z.strictObject({
  kind: z.literal('delete'),
  path,
  before: leaf,
  target: existing,
})
const replaceStep = z.strictObject({
  kind: z.literal('replace'),
  path,
  before: leaf,
  after: leaf,
  target: existing,
})
const addStep = z.strictObject({
  kind: z.literal('add'),
  path,
  after: leaf,
  target: vacant,
})
const moveStep = z.strictObject({
  kind: z.literal('move'),
  path,
  before: leaf,
  after: leaf,
  target: existing,
  destination: vacant,
})
const step = z.discriminatedUnion('kind', [
  deleteStep,
  replaceStep,
  addStep,
  moveStep,
])
const plan = z.strictObject({
  format: z.literal(1),
  checkpoint: z.strictObject({
    baseCommit: sha,
    remoteCommit: sha,
    baseVersion: version,
  }),
  baseTreeSha: sha,
  remoteTreeSha: sha,
  baseContentDigest: digest,
  remoteContentDigest: digest,
  steps: z.array(step).min(1).max(maxPaths),
})

const intent = z.strictObject({
  attemptId: z.uuid(),
  projectId: id,
  editorId: id,
  linkId: id,
  grant: z.strictObject({
    ownerId: id,
    connectionGeneration: z.uuid(),
    ownershipRevision: z.uuid().nullable(),
  }),
  scope: z.strictObject({
    repoId: positive,
    repoFullName: z.string().min(1).max(140),
    defaultBranchName: z.string().min(1).max(1024),
    installationId: positive,
    revision: z.uuid(),
  }),
  plan,
  // Classification of staged immutable blobs is frozen before admission.
  resultKinds: z
    .array(z.enum(['absent', 'document', 'file']))
    .min(1)
    .max(maxPaths),
  parentBindings: z
    .array(z.strictObject({ parentId: id, sourceParentId: id.optional() }))
    .min(1)
    .max(maxPaths),
})
// Bind the precise destination identity before any non-idempotent publish.
const candidate = z.strictObject({
  action: z.enum(['add', 'replace', 'delete', 'move']),
  path,
  entityId: id,
  entityKind: z.enum(['document', 'file']),
  parentId: id,
  contentHash: sha,
  priorVersionOrRev: version.optional(),
  sourcePath: path.optional(),
  sourceParentId: id.optional(),
  replacedId: id.optional(),
})
const absence = z.strictObject({
  kind: z.literal('absent'),
  path,
  retiredId: id,
  parentId: id,
  retirementId: z.uuid().optional(),
})
const presentFields = {
  path,
  contentHash: sha,
  parentId: id,
  sourceParentId: id.optional(),
  sourceAbsent: path.optional(),
  replacedId: id.optional(),
  retirementId: z.uuid().optional(),
}
const presentDoc = z.strictObject({
  kind: z.literal('document'),
  docId: id,
  version,
  ...presentFields,
})
const presentFile = z.strictObject({
  kind: z.literal('file'),
  fileId: id,
  rev: version,
  ...presentFields,
})
const effect = z.discriminatedUnion('kind', [absence, presentDoc, presentFile])
const proof = z.strictObject({
  ticketId: z.uuid(),
  historyVersion: version,
  historyDigest: digest,
  effect,
})
const dispatch = z.strictObject({
  ticketId: z.uuid(),
  claimedAt: z.date(),
  candidate,
  verified: proof.optional(),
})
const terminal = z.strictObject({
  historyVersion: version,
  historyDigest: digest,
  remoteCommit: sha,
  remoteTreeSha: sha,
  proofDigest: digest,
})
const observedTerminal = terminal.omit({ proofDigest: true }).extend({
  effects: z.array(effect).max(maxPaths),
})
const journal = z.strictObject({
  intent,
  intentDigest: digest,
  dispatches: z.array(dispatch).max(maxPaths),
  verified: terminal.optional(),
})

// Shared checked schemas for the versioned schedule implementation. Existing
// v1 parsing and digest key order remain unchanged.
export const structuralLeafSchemas = {
  id,
  version,
  path,
  sha,
  digest,
  deleteStep,
  replaceStep,
  addStep,
  moveStep,
  plan,
  intent,
  candidate,
  effect,
  proof,
  terminal,
  dispatch,
  absence,
  presentDoc,
  presentFile,
}

/** @typedef {z.infer<typeof intent>} StructuralPullIntent */
/** @typedef {z.infer<typeof journal>} StructuralPullJournal */
/** @typedef {z.infer<typeof step>} StructuralPullStep */
/** @typedef {z.infer<typeof proof>} StructuralPullProof */
/** @typedef {z.infer<typeof effect>} StructuralPullEffect */
/** @typedef {z.infer<typeof candidate>} StructuralPullCandidate */

/** @param {string} purpose @param {unknown} payload */
export function structuralPullDigest(purpose, payload) {
  return createHash('sha256')
    .update(JSON.stringify([purpose, payload]))
    .digest('hex')
}

/** @param {z.infer<typeof existing>} target */
export function targetId(target) {
  return target.kind === 'document' ? target.docId : target.fileId
}
/** @param {z.infer<typeof presentDoc> | z.infer<typeof presentFile>} target */
function presentId(target) {
  return target.kind === 'document' ? target.docId : target.fileId
}

/**
 * Shared leaf-plan validation; the schedule variant additionally validates
 * ordered explicit folder dependencies before it may dispatch anything.
 * @param {Omit<z.infer<typeof plan>, 'format'>} p
 * @param {string[]} resultKinds
 */
export function validLeafPlan(p, resultKinds) {
  if (
    p.checkpoint.baseCommit === p.checkpoint.remoteCommit ||
    p.baseTreeSha === p.remoteTreeSha ||
    p.baseContentDigest === p.remoteContentDigest ||
    resultKinds.length !== p.steps.length ||
    p.steps.length === 0
  )
    return false
  const order = { delete: 0, move: 1, replace: 2, add: 3 }
  const paths = new Set()
  const targets = new Set()
  const spellings = new Map()
  for (const [i, item] of p.steps.entries()) {
    const previous = p.steps[i - 1]
    if (
      previous &&
      (order[previous.kind] > order[item.kind] ||
        (previous.kind === item.kind &&
          gitPathOrder(previous.path, item.path) >= 0))
    )
      return false
    if (
      'before' in item &&
      (item.before.path !== item.path ||
        (item.target.kind === 'document' &&
          item.target.contentHash !== item.before.sha))
    )
      return false
    if (item.kind !== 'add') {
      const key = targetId(item.target)
      if (targets.has(key)) return false
      targets.add(key)
    }
    if (item.kind === 'move') {
      if (
        item.before.sha !== item.after.sha ||
        item.after.path === item.path ||
        resultKinds[i] !== item.target.kind
      )
        return false
    } else if ('after' in item && item.after.path !== item.path) return false
    if ((item.kind === 'delete') !== (resultKinds[i] === 'absent')) return false
    if (item.kind === 'replace' && item.before.sha === item.after.sha)
      return false
    if (
      item.kind === 'replace' &&
      item.target.kind === 'file' &&
      resultKinds[i] === 'file' &&
      item.target.rev === Number.MAX_SAFE_INTEGER
    )
      return false
    for (const name of item.kind === 'move'
      ? [item.path, item.after.path]
      : [item.path]) {
      if (paths.has(name)) return false
      paths.add(name)
      const parts = name.split('/')
      for (let j = 1; j <= parts.length; j++) {
        const prefix = parts.slice(0, j).join('/')
        const folded = prefix.normalize('NFC').toLowerCase()
        if (spellings.has(folded) && spellings.get(folded) !== prefix)
          return false
        spellings.set(folded, prefix)
      }
    }
  }
  return (
    paths.size <= maxPaths &&
    ![...paths].some(a => [...paths].some(b => b.startsWith(a + '/')))
  )
}

/** @param {StructuralPullIntent} value */
function validIntent(value) {
  const { plan, resultKinds, parentBindings } = value
  return (
    parentBindings.length === plan.steps.length &&
    parentBindings.every(
      (binding, i) =>
        (binding.sourceParentId !== undefined) ===
        (plan.steps[i].kind === 'move')
    ) &&
    validLeafPlan(plan, resultKinds)
  )
}

/** @param {StructuralPullIntent} value */
function intentHash(value) {
  // Zod reconstructs each strict object with the explicit schema key order.
  return structuralPullDigest('github-structural-pull-intent-v1', value)
}

/**
 * Validate an exact destination identity against its frozen plan step.
 * Parent identity must be drawn from authoritative project structure by the
 * dispatcher. The journal never invents destination or parent IDs on recovery.
 * @param {StructuralPullStep} item
 * @param {string} resultKind
 * @param {{parentId:string,sourceParentId?:string}} binding
 * @param {StructuralPullCandidate} candidate
 */
export function matchesLeafCandidate(item, resultKind, binding, candidate) {
  const expectedVersion =
    item.kind === 'add'
      ? undefined
      : item.target.kind === 'document'
        ? item.target.version
        : item.target.rev
  if (
    candidate.parentId !== binding.parentId ||
    candidate.sourceParentId !== binding.sourceParentId ||
    candidate.priorVersionOrRev !== expectedVersion ||
    candidate.action !== item.kind ||
    candidate.path !== ('after' in item ? item.after.path : item.path) ||
    candidate.contentHash !==
      ('after' in item ? item.after.sha : item.before.sha) ||
    candidate.entityKind !==
      (item.kind === 'delete' ? item.target.kind : resultKind)
  )
    return false
  const expectedSource = item.kind === 'move' ? item.path : undefined
  if (
    candidate.sourcePath !== expectedSource ||
    (candidate.sourceParentId !== undefined) !== (item.kind === 'move')
  )
    return false
  if (item.kind === 'add') return candidate.replacedId === undefined
  const target = targetId(item.target)
  // Normal binary replacement swaps the file ID and increments the old rev.
  // Only an editable-to-editable replacement retains the existing identity.
  if (
    item.kind !== 'replace' ||
    (item.target.kind === 'document' && candidate.entityKind === 'document')
  ) {
    return candidate.entityId === target && candidate.replacedId === undefined
  }
  return candidate.replacedId === target && candidate.entityId !== target
}

/**
 * Check only a proof for the frozen step. An authoritative caller still must
 * prove the normal mutation, history and current grant/ref before confirming.
 * @param {StructuralPullStep} step
 * @param {string} resultKind
 * @param {StructuralPullProof} receipt
 * @param {StructuralPullCandidate} candidate
 */
export function matchesLeafEffect(step, resultKind, receipt, candidate) {
  const result = receipt.effect
  if (result.kind !== resultKind || result.parentId !== candidate.parentId)
    return false
  if (step.kind === 'delete') {
    return (
      result.kind === 'absent' &&
      result.path === step.path &&
      result.retiredId === candidate.entityId &&
      result.retirementId ===
        (step.target.kind === 'document' ? receipt.ticketId : undefined)
    )
  }
  if (
    result.kind === 'absent' ||
    result.path !== step.after.path ||
    result.contentHash !== candidate.contentHash ||
    presentId(result) !== candidate.entityId ||
    result.sourceParentId !== candidate.sourceParentId
  )
    return false
  if (step.kind === 'move') {
    return (
      result.sourceAbsent === step.path &&
      presentId(result) === targetId(step.target) &&
      result.replacedId === undefined &&
      result.retirementId === undefined &&
      (step.target.kind === 'document' && result.kind === 'document'
        ? result.version === step.target.version
        : step.target.kind === 'file' &&
          result.kind === 'file' &&
          result.rev === step.target.rev)
    )
  }
  if (result.sourceAbsent !== undefined) return false
  if (step.kind === 'add')
    return result.replacedId === undefined && result.retirementId === undefined
  if (step.target.kind === 'document' && result.kind === 'document') {
    return (
      result.docId === step.target.docId &&
      result.replacedId === undefined &&
      result.retirementId === undefined &&
      result.version > step.target.version
    )
  }
  if (step.target.kind === 'file' && result.kind === 'file') {
    return (
      result.replacedId === step.target.fileId &&
      result.fileId !== step.target.fileId &&
      result.retirementId === undefined &&
      result.rev === step.target.rev + 1
    )
  }
  return (
    result.replacedId === targetId(step.target) &&
    presentId(result) !== targetId(step.target) &&
    result.retirementId ===
      (step.target.kind === 'document' ? receipt.ticketId : undefined)
  )
}

/** @param {StructuralPullJournal} value */
function terminalDigest(value) {
  return structuralPullDigest('github-structural-pull-proof-v1', [
    value.intentDigest,
    value.dispatches,
  ])
}

/** @param {unknown} input @returns {StructuralPullJournal | null} */
export function readStructuralPullJournal(input) {
  const parsed = journal.safeParse(input)
  if (!parsed.success) return null
  const value = parsed.data
  if (
    !validIntent(value.intent) ||
    intentHash(value.intent) !== value.intentDigest ||
    value.dispatches.length > value.intent.plan.steps.length
  )
    return null
  const tickets = new Set()
  const initialIds = new Set(
    value.intent.plan.steps.flatMap(step =>
      step.kind === 'add' ? [] : [targetId(step.target)]
    )
  )
  const freshIds = new Set()
  let previousVersion = value.intent.plan.checkpoint.baseVersion
  let incomplete = false
  for (const [index, item] of value.dispatches.entries()) {
    if (
      incomplete ||
      tickets.has(item.ticketId) ||
      !matchesLeafCandidate(
        value.intent.plan.steps[index],
        value.intent.resultKinds[index],
        value.intent.parentBindings[index],
        item.candidate
      )
    )
      return null
    const planned = value.intent.plan.steps[index]
    if (
      planned.kind === 'add' ||
      (planned.kind === 'replace' &&
        item.candidate.entityId !== targetId(planned.target))
    ) {
      const entityId = item.candidate.entityId
      if (initialIds.has(entityId) || freshIds.has(entityId)) return null
      freshIds.add(entityId)
    }
    tickets.add(item.ticketId)
    if (!item.verified) {
      incomplete = true
      continue
    }
    if (
      item.verified.ticketId !== item.ticketId ||
      item.verified.historyVersion <= previousVersion ||
      !matchesLeafEffect(
        value.intent.plan.steps[index],
        value.intent.resultKinds[index],
        item.verified,
        item.candidate
      )
    )
      return null
    previousVersion = item.verified.historyVersion
  }
  if (value.verified) {
    const last = value.dispatches.at(-1)?.verified
    if (
      incomplete ||
      value.dispatches.length !== value.intent.plan.steps.length ||
      value.verified.historyVersion !== last?.historyVersion ||
      value.verified.historyDigest !== last?.historyDigest ||
      value.verified.historyDigest !== value.intent.plan.remoteContentDigest ||
      value.verified.remoteCommit !==
        value.intent.plan.checkpoint.remoteCommit ||
      value.verified.remoteTreeSha !== value.intent.plan.remoteTreeSha ||
      value.verified.proofDigest !== terminalDigest(value)
    )
      return null
  }
  return value
}

/** @param {unknown} input @returns {StructuralPullJournal | null} */
export function createStructuralPullJournal(input) {
  const parsed = intent.safeParse(input)
  if (!parsed.success || !validIntent(parsed.data)) return null
  return {
    intent: parsed.data,
    intentDigest: intentHash(parsed.data),
    dispatches: [],
  }
}

/** @param {unknown} input @param {string} ticketId @param {Date} claimedAt @param {unknown} candidate */
export function dispatchStructuralPullStep(
  input,
  ticketId,
  claimedAt,
  candidate
) {
  const value = readStructuralPullJournal(input)
  if (
    !value ||
    value.verified ||
    value.dispatches.length >= value.intent.plan.steps.length ||
    (value.dispatches.length > 0 && !value.dispatches.at(-1)?.verified)
  )
    return null
  return readStructuralPullJournal({
    ...value,
    dispatches: [...value.dispatches, { ticketId, claimedAt, candidate }],
  })
}

/** @param {unknown} input @param {unknown} observation */
export function confirmStructuralPullStep(input, observation) {
  const value = readStructuralPullJournal(input)
  const last = value?.dispatches.at(-1)
  const parsed = proof.safeParse(observation)
  if (!value || value.verified || !last || last.verified || !parsed.success)
    return null
  return readStructuralPullJournal({
    ...value,
    dispatches: [
      ...value.dispatches.slice(0, -1),
      { ...last, verified: parsed.data },
    ],
  })
}

/** @param {unknown} input @param {unknown} observation */
export function sealStructuralPullJournal(input, observation) {
  const value = readStructuralPullJournal(input)
  const parsed = observedTerminal.safeParse(observation)
  if (!value || value.verified || !parsed.success) return null
  const { effects, ...verified } = parsed.data
  if (
    JSON.stringify(effects) !==
    JSON.stringify(value.dispatches.map(d => d.verified?.effect))
  )
    return null
  return readStructuralPullJournal({
    ...value,
    verified: { ...verified, proofDigest: terminalDigest(value) },
  })
}

/**
 * Both persisted variants admit only the exact next dispatch, confirmation,
 * or seal; reconstruct it from the already validated prior state.
 * @template {{intentDigest:string,dispatches:Array<{ticketId:string,claimedAt:Date,candidate:unknown,verified?:unknown,executor?:unknown}>,verified?:unknown}} T
 * @param {T|null} prior
 * @param {T|null} target
 * @param {{
 *   dispatch:(prior:T,ticketId:string,claimedAt:Date,candidate:unknown,executor?:unknown)=>T|null,
 *   confirm:(prior:T,proof:unknown)=>T|null,
 *   seal:(prior:T,proof:unknown)=>T|null,
 *   terminalObservation:(target:T)=>unknown,
 * }} operations
 */
export function exactStructuralJournalTransition(prior, target, operations) {
  if (
    !prior ||
    !target ||
    prior.verified ||
    prior.intentDigest !== target.intentDigest
  )
    return false
  const last = target.dispatches.at(-1)
  const expected = target.verified
    ? operations.seal(prior, operations.terminalObservation(target))
    : last &&
      (target.dispatches.length > prior.dispatches.length
        ? operations.dispatch(
            prior,
            last.ticketId,
            last.claimedAt,
            last.candidate,
            last.executor
          )
        : operations.confirm(prior, last.verified))
  return expected != null && JSON.stringify(expected) === JSON.stringify(target)
}

/** @param {StructuralPullJournal} current @param {StructuralPullJournal} next */
export function isStructuralPullTransition(current, next) {
  return exactStructuralJournalTransition(
    readStructuralPullJournal(current),
    readStructuralPullJournal(next),
    {
      dispatch: dispatchStructuralPullStep,
      confirm: confirmStructuralPullStep,
      seal: sealStructuralPullJournal,
      terminalObservation: target =>
        target.verified && {
          historyVersion: target.verified.historyVersion,
          historyDigest: target.verified.historyDigest,
          remoteCommit: target.verified.remoteCommit,
          remoteTreeSha: target.verified.remoteTreeSha,
          effects: target.dispatches.map(d => d.verified?.effect),
        },
    }
  )
}
