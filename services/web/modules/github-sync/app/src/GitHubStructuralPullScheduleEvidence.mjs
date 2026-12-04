// @ts-check
import { z } from 'zod'
import {
  structuralLeafSchemas as leaf,
  validLeafPlan,
  matchesLeafCandidate,
  matchesLeafEffect,
  targetId,
  structuralPullDigest,
  exactStructuralJournalTransition,
} from './GitHubStructuralPullEvidence.mjs'

/** Versioned storage limit; the runtime may admit fewer scheduled steps. */
export const maxScheduledJournalSteps = 64
const { id, version, path, digest } = leaf
const parentPath = z.union([z.literal(''), path])
const existingParent = z.strictObject({
  kind: z.literal('existing'),
  path: parentPath,
  folderId: id,
})
const createdParent = z.strictObject({
  kind: z.literal('created'),
  path,
  ordinal: version.max(maxScheduledJournalSteps - 1),
})
const parent = z.discriminatedUnion('kind', [existingParent, createdParent])
const addFolder = z.strictObject({
  kind: z.literal('add-folder'),
  path,
  parent,
})
const scheduledStep = z.discriminatedUnion('kind', [
  addFolder,
  leaf.addStep.extend({ parent }),
  leaf.deleteStep.extend({ parent: existingParent }),
  leaf.replaceStep.extend({ parent: existingParent }),
  leaf.moveStep.extend({ parent: existingParent, destinationParent: parent }),
])
const schedule = leaf.plan.extend({
  format: z.literal(2),
  steps: z.array(scheduledStep).min(1).max(maxScheduledJournalSteps),
})
const intent = leaf.intent
  .omit({ plan: true, resultKinds: true, parentBindings: true })
  .extend({
    plan: schedule,
    resultKinds: z
      .array(z.enum(['folder', 'absent', 'document', 'file']))
      .min(1)
      .max(maxScheduledJournalSteps),
    baseStructureVersion: version,
    stepHistoryDigests: z.array(digest).min(1).max(maxScheduledJournalSteps),
  })
const folderCandidate = z.strictObject({
  action: z.literal('add-folder'),
  path,
  entityKind: z.literal('folder'),
  entityId: id,
  parentId: id,
  structureVersionBefore: version,
})
const leafCandidate = leaf.candidate.extend({ structureVersionBefore: version })
const candidate = z.union([folderCandidate, leafCandidate])
const folderTopology = z.strictObject({
  kind: z.literal('folder'),
  path,
  folderId: id,
  parentId: id,
})
const folderEffect = folderTopology.extend({ empty: z.literal(true) })
const stepEffect = z.union([folderEffect, leaf.effect])
const finalEffect = z.union([folderTopology, leaf.effect])
const proof = leaf.proof.extend({
  structureVersion: version,
  effect: stepEffect,
})
// Existing editor dispatches omit this field, preserving their canonical
// serialized shape and proof digest. New owner work is explicitly attributed.
const ownerExecutor = z.strictObject({
  kind: z.literal('owner-resume'),
  ownerId: id,
})
const dispatch = leaf.dispatch.extend({
  candidate,
  verified: proof.optional(),
  executor: ownerExecutor.optional(),
})
const terminal = leaf.terminal.extend({ structureVersion: version })
const observedTerminal = terminal.omit({ proofDigest: true }).extend({
  effects: z.array(finalEffect).min(1).max(maxScheduledJournalSteps),
})
const journal = z.strictObject({
  intent,
  intentDigest: digest,
  dispatches: z.array(dispatch).max(maxScheduledJournalSteps),
  verified: terminal.optional(),
})

/** @typedef {z.infer<typeof intent>} ScheduledStructuralPullIntent */
/** @typedef {z.infer<typeof journal>} ScheduledStructuralPullJournal */
/** @typedef {z.infer<typeof candidate>} ScheduledStructuralPullCandidate */
/** @typedef {z.infer<typeof ownerExecutor>} ScheduledStructuralPullOwnerExecutor */
/** @typedef {z.infer<typeof stepEffect>} ScheduledStructuralPullEffect */
/** @typedef {z.infer<typeof finalEffect>} ScheduledStructuralFinalEffect */
/** @typedef {z.infer<typeof scheduledStep>} ScheduledStep */
/** @typedef {z.infer<typeof parent>} ParentBinding */

/** @param {string} value */
function dirname(value) {
  return value.slice(0, Math.max(0, value.lastIndexOf('/')))
}
/** @param {ScheduledStructuralPullIntent} value */
function intentDigest(value) {
  return structuralPullDigest('github-structural-pull-intent-v2', value)
}

/** @param {ScheduledStep} step @param {string} resultKind */
function structureDelta(step, resultKind) {
  return step.kind === 'replace' &&
    step.target.kind === 'document' &&
    resultKind === 'document'
    ? 0
    : 1
}

/**
 * Verify inline dependencies, exact ancestry and the existing v1 leaf plan.
 * Created folders must precede and be needed by another scheduled step.
 * @param {ScheduledStructuralPullIntent} value
 */
function validSchedule(value) {
  const { plan, resultKinds, stepHistoryDigests, baseStructureVersion } = value
  const leaves = plan.steps.filter(step => step.kind !== 'add-folder')
  const leafKinds = resultKinds.filter(
    (_, index) => plan.steps[index]?.kind !== 'add-folder'
  )
  if (
    resultKinds.length !== plan.steps.length ||
    stepHistoryDigests.length !== plan.steps.length ||
    stepHistoryDigests.at(-1) !== plan.remoteContentDigest ||
    !validLeafPlan({ ...plan, steps: leaves }, leafKinds)
  )
    return false

  const plannedFolders = new Set()
  for (const step of plan.steps) {
    if (step.kind !== 'add-folder') continue
    if (plannedFolders.has(step.path)) return false
    plannedFolders.add(step.path)
  }
  const existingByPath = new Map()
  const existingById = new Map()
  const referencedFolders = new Set()
  const leafIds = new Set(
    leaves.flatMap(step => (step.kind === 'add' ? [] : [targetId(step.target)]))
  )
  const leafPaths = new Set(
    leaves.flatMap(step =>
      step.kind === 'move' ? [step.path, step.after.path] : [step.path]
    )
  )
  const spellings = new Map()
  /** @param {string} value */
  function distinctSpelling(value) {
    const parts = value.split('/')
    for (let i = 1; i <= parts.length; i++) {
      const prefix = parts.slice(0, i).join('/')
      const key = prefix.normalize('NFC').toLowerCase()
      if (spellings.has(key) && spellings.get(key) !== prefix) return false
      spellings.set(key, prefix)
    }
    return true
  }
  if (
    ![...leafPaths].every(distinctSpelling) ||
    ![...plannedFolders].every(
      folder =>
        distinctSpelling(folder) &&
        ![...leafPaths].some(
          name => folder === name || folder.startsWith(name + '/')
        )
    )
  )
    return false

  /** @param {ParentBinding} binding @param {string} target @param {number} ordinal */
  function validParent(binding, target, ordinal) {
    if (binding.path !== dirname(target) || !distinctSpelling(binding.path))
      return false
    if (binding.kind === 'created') {
      const earlier = plan.steps[binding.ordinal]
      if (
        binding.ordinal >= ordinal ||
        earlier?.kind !== 'add-folder' ||
        earlier.path !== binding.path
      )
        return false
      referencedFolders.add(binding.ordinal)
      return true
    }
    if (
      [...plannedFolders].some(
        folder =>
          binding.path === folder || binding.path.startsWith(folder + '/')
      ) ||
      leafIds.has(binding.folderId) ||
      [...leafPaths].some(
        name => binding.path === name || binding.path.startsWith(name + '/')
      ) ||
      (existingByPath.has(binding.path) &&
        existingByPath.get(binding.path) !== binding.folderId) ||
      (existingById.has(binding.folderId) &&
        existingById.get(binding.folderId) !== binding.path)
    )
      return false
    existingByPath.set(binding.path, binding.folderId)
    existingById.set(binding.folderId, binding.path)
    return true
  }
  let structureVersion = baseStructureVersion
  let previousDigest = plan.baseContentDigest
  for (const [ordinal, step] of plan.steps.entries()) {
    if (
      !validParent(step.parent, step.path, ordinal) ||
      (step.kind === 'move' &&
        !validParent(step.destinationParent, step.after.path, ordinal))
    )
      return false
    const isFolder = step.kind === 'add-folder'
    if (
      isFolder !== (resultKinds[ordinal] === 'folder') ||
      (isFolder
        ? stepHistoryDigests[ordinal] !== previousDigest
        : stepHistoryDigests[ordinal] === previousDigest)
    )
      return false
    previousDigest = stepHistoryDigests[ordinal]
    structureVersion += structureDelta(step, resultKinds[ordinal])
    if (!Number.isSafeInteger(structureVersion)) return false
  }
  return referencedFolders.size === plannedFolders.size
}

/** @param {ParentBinding} binding @param {ScheduledStructuralPullJournal['dispatches']} prefix */
function resolveParent(binding, prefix) {
  if (binding.kind === 'existing') return binding.folderId
  const earlier = prefix[binding.ordinal]?.verified?.effect
  return earlier?.kind === 'folder' && earlier.path === binding.path
    ? earlier.folderId
    : null
}

/** @param {ScheduledStructuralPullJournal} value */
function originalIds(value) {
  const known = new Set()
  for (const step of value.intent.plan.steps) {
    const bindings =
      step.kind === 'move'
        ? [step.parent, step.destinationParent]
        : [step.parent]
    for (const binding of bindings) {
      if (binding.kind === 'existing') known.add(binding.folderId)
    }
    if ('before' in step) known.add(targetId(step.target))
  }
  return known
}

/** @param {ScheduledStructuralPullJournal} value */
function terminalEffects(value) {
  return value.dispatches.map(record => {
    const observed = record.verified?.effect
    if (observed?.kind !== 'folder') return observed
    const { empty: _empty, ...topology } = observed
    return topology
  })
}

/** @param {ScheduledStructuralPullJournal} value */
function proofDigest(value) {
  return structuralPullDigest('github-structural-pull-proof-v2', [
    value.intentDigest,
    value.dispatches,
    terminalEffects(value),
  ])
}

/**
 * Validate exact prefix and parent resolution; no active recovery ever
 * derives a new entity ID from a path or a byte-equivalent entity.
 * @param {unknown} input
 * @returns {ScheduledStructuralPullJournal|null}
 */
export function readScheduledStructuralPullJournal(input) {
  const parsed = journal.safeParse(input)
  if (!parsed.success) return null
  const value = parsed.data
  const { intent } = value
  if (
    !validSchedule(intent) ||
    intentDigest(intent) !== value.intentDigest ||
    value.dispatches.length > intent.plan.steps.length
  )
    return null
  const original = originalIds(value)
  const fresh = new Set()
  const tickets = new Set()
  let previousStructure = intent.baseStructureVersion
  let previousHistory = intent.plan.checkpoint.baseVersion
  let previousDigest = intent.plan.baseContentDigest
  let incomplete = false
  let ownerSuffix = false
  for (const [index, item] of value.dispatches.entries()) {
    const step = intent.plan.steps[index]
    const { candidate, verified, executor } = item
    if (executor) {
      if (index === 0 || executor.ownerId !== intent.grant.ownerId) return null
      ownerSuffix = true
    } else if (ownerSuffix) return null
    if (
      incomplete ||
      tickets.has(item.ticketId) ||
      candidate.structureVersionBefore !== previousStructure
    )
      return null
    tickets.add(item.ticketId)
    const source = resolveParent(step.parent, value.dispatches.slice(0, index))
    const destination =
      step.kind === 'move'
        ? resolveParent(
            step.destinationParent,
            value.dispatches.slice(0, index)
          )
        : source
    if (!source || !destination || candidate.parentId !== destination)
      return null
    if (step.kind === 'add-folder') {
      if (candidate.action !== 'add-folder' || candidate.path !== step.path)
        return null
    } else {
      if (
        candidate.action === 'add-folder' ||
        !matchesLeafCandidate(
          step,
          intent.resultKinds[index],
          {
            parentId: destination,
            ...(step.kind === 'move' ? { sourceParentId: source } : {}),
          },
          candidate
        )
      )
        return null
    }
    if (
      step.kind === 'add-folder' ||
      step.kind === 'add' ||
      (step.kind === 'replace' && candidate.entityId !== targetId(step.target))
    ) {
      if (original.has(candidate.entityId) || fresh.has(candidate.entityId))
        return null
      fresh.add(candidate.entityId)
    }
    if (!verified) {
      incomplete = true
      continue
    }
    const nextStructure =
      previousStructure + structureDelta(step, intent.resultKinds[index])
    if (
      verified.ticketId !== item.ticketId ||
      verified.structureVersion !== nextStructure ||
      verified.historyDigest !== intent.stepHistoryDigests[index]
    )
      return null
    if (step.kind === 'add-folder') {
      if (
        candidate.action !== 'add-folder' ||
        verified.effect.kind !== 'folder' ||
        verified.effect.path !== step.path ||
        verified.effect.folderId !== candidate.entityId ||
        verified.effect.parentId !== destination ||
        verified.historyVersion !== previousHistory ||
        verified.historyDigest !== previousDigest
      )
        return null
    } else {
      if (
        candidate.action === 'add-folder' ||
        verified.effect.kind === 'folder' ||
        verified.historyVersion <= previousHistory ||
        !matchesLeafEffect(
          step,
          intent.resultKinds[index],
          { ...verified, effect: verified.effect },
          candidate
        )
      )
        return null
    }
    previousStructure = nextStructure
    previousHistory = verified.historyVersion
    previousDigest = verified.historyDigest
  }
  if (value.verified) {
    if (
      incomplete ||
      value.dispatches.length !== intent.plan.steps.length ||
      value.verified.structureVersion !== previousStructure ||
      value.verified.historyVersion !== previousHistory ||
      value.verified.historyDigest !== previousDigest ||
      previousDigest !== intent.plan.remoteContentDigest ||
      value.verified.remoteCommit !== intent.plan.checkpoint.remoteCommit ||
      value.verified.remoteTreeSha !== intent.plan.remoteTreeSha ||
      value.verified.proofDigest !== proofDigest(value)
    )
      return null
  }
  return value
}

/**
 * Bind the advisory owner resume action to the exact validated durable prefix.
 * The caller must separately prove a nonempty confirmed, incomplete prefix.
 * @param {unknown} input
 */
export function scheduledStructuralPullPrefixDigest(input) {
  const value = readScheduledStructuralPullJournal(input)
  return value
    ? structuralPullDigest('github-structural-pull-resume-prefix-v2', [
        value.intentDigest,
        value.dispatches,
      ])
    : null
}

/** @param {unknown} input @returns {ScheduledStructuralPullJournal|null} */
export function createScheduledStructuralPullJournal(input) {
  const parsed = intent.safeParse(input)
  if (!parsed.success || !validSchedule(parsed.data)) return null
  return {
    intent: parsed.data,
    intentDigest: intentDigest(parsed.data),
    dispatches: [],
  }
}

/**
 * @param {unknown} input @param {string} ticketId @param {Date} claimedAt
 * @param {unknown} candidate @param {unknown} [executor]
 */
export function dispatchScheduledStructuralPullStep(
  input,
  ticketId,
  claimedAt,
  candidate,
  executor
) {
  const value = readScheduledStructuralPullJournal(input)
  if (
    !value ||
    value.verified ||
    value.dispatches.length >= value.intent.plan.steps.length ||
    (value.dispatches.length > 0 && !value.dispatches.at(-1)?.verified)
  )
    return null
  return readScheduledStructuralPullJournal({
    ...value,
    dispatches: [
      ...value.dispatches,
      {
        ticketId,
        claimedAt,
        candidate,
        ...(executor === undefined ? {} : { executor }),
      },
    ],
  })
}

/** @param {unknown} input @param {unknown} observation */
export function confirmScheduledStructuralPullStep(input, observation) {
  const value = readScheduledStructuralPullJournal(input)
  const last = value?.dispatches.at(-1)
  const parsed = proof.safeParse(observation)
  if (!value || value.verified || !last || last.verified || !parsed.success)
    return null
  return readScheduledStructuralPullJournal({
    ...value,
    dispatches: [
      ...value.dispatches.slice(0, -1),
      { ...last, verified: parsed.data },
    ],
  })
}

/** @param {unknown} input @param {unknown} observation */
export function sealScheduledStructuralPullJournal(input, observation) {
  const value = readScheduledStructuralPullJournal(input)
  const parsed = observedTerminal.safeParse(observation)
  if (!value || value.verified || !parsed.success) return null
  const { effects, ...verified } = parsed.data
  if (JSON.stringify(effects) !== JSON.stringify(terminalEffects(value)))
    return null
  return readScheduledStructuralPullJournal({
    ...value,
    verified: { ...verified, proofDigest: proofDigest(value) },
  })
}

/** @param {unknown} current @param {unknown} next */
export function isScheduledStructuralPullTransition(current, next) {
  return exactStructuralJournalTransition(
    readScheduledStructuralPullJournal(current),
    readScheduledStructuralPullJournal(next),
    {
      dispatch: dispatchScheduledStructuralPullStep,
      confirm: confirmScheduledStructuralPullStep,
      seal: sealScheduledStructuralPullJournal,
      terminalObservation: target => {
        if (!target.verified) return null
        const { proofDigest: _digest, ...verified } = target.verified
        return { ...verified, effects: terminalEffects(target) }
      },
    }
  )
}
