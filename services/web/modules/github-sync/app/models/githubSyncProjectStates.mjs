// @ts-check
import mongoose from '../../../../app/src/infrastructure/Mongoose.mjs'
import { readStoredStructuralPullJournal } from '../src/GitHubStructuralPullJournal.mjs'

const { Schema } = mongoose
const { ObjectId } = Schema

const delegationSchema = new Schema(
  {
    ownerId: { type: String, required: true },
    ownershipRevision: { type: String, default: null },
    connectionGeneration: { type: String, required: true },
    repoId: { type: Number, required: true },
    repoFullName: { type: String, required: true },
    defaultBranchName: { type: String, required: true },
    installationId: { type: Number, required: true },
    editorIds: { type: [String], required: true, default: undefined },
    editorGenerations: { type: Map, of: String },
  },
  { _id: false }
)

const pendingPullDocumentSchema = new Schema(
  {
    path: { type: String, required: true },
    docId: { type: String, required: true },
  },
  { _id: false }
)
const pendingPullRecoverySchema = new Schema(
  {
    linkId: { type: String, required: true },
    repoId: { type: Number, required: true },
    repoFullName: { type: String, required: true },
    defaultBranchName: { type: String, required: true },
    installationId: Number,
    baseCommit: { type: String, required: true },
    baseVersion: { type: Number, required: true },
    snapshotDigest: { type: String, required: true },
    documents: { type: [pendingPullDocumentSchema], required: true },
  },
  { _id: false }
)
const verifiedPullSchema = new Schema(
  {
    version: { type: Number, required: true },
    documentVersionsDigest: { type: String, required: true },
  },
  { _id: false }
)
const mixedDocumentDispatchSchema = new Schema(
  {
    ticketId: { type: String, required: true },
    claimedAt: { type: Date, required: true },
    verified: Schema.Types.Mixed,
  },
  { _id: false }
)

const mixedJournalSchema = new Schema(
  {
    // The checked journal schema validates the complete immutable envelope.
    intent: { type: Schema.Types.Mixed, required: true },
    intentDigest: { type: String, required: true, match: /^[0-9a-f]{64}$/ },
    commit: String,
    refDispatch: String,
    verified: Schema.Types.Mixed,
    documentDispatches: { type: Map, of: mixedDocumentDispatchSchema },
  },
  { _id: false }
)

const pendingPullSchema = new Schema(
  {
    attemptId: { type: String, required: true },
    editorId: { type: String, required: true },
    remoteCommit: { type: String, required: true },
    startedAt: { type: Date, required: true },
    recovery: pendingPullRecoverySchema,
    verified: verifiedPullSchema,
    mixed: mixedJournalSchema,
    // Strictly validated immutable intent, bounded dispatch prefix and seal.
    // Mixed preserves canonical key ordering and rejects unknown data through
    // the same parser used on every structural state transition.
    structural: {
      type: Schema.Types.Mixed,
      validate: {
        validator: (/** @type {unknown} */ value) =>
          readStoredStructuralPullJournal(value) !== null,
        message: 'Invalid structural pull journal',
      },
    },
  },
  { _id: false }
)

export const GitHubSyncProjectStatesSchema = new Schema(
  {
    projectId: { type: ObjectId, ref: 'Project', required: true, unique: true },
    repoFullName: { type: String, required: true },
    repoId: Number,
    defaultBranchName: { type: String, default: null },
    delegationRevision: String,
    delegation: delegationSchema,
    mergeStatus: {
      type: String,
      enum: ['clean', 'conflict', 'diverged'],
      default: 'clean',
    },
    lastSyncCommit: { type: String, default: null },
    lastSyncVersion: { type: Number, default: null },
    pendingPull: pendingPullSchema,
    personalMergeId: String,
    lastSettledOutgoingAttemptId: String,
    lastSettledMixedAttemptId: String,
    unmergedBranchName: { type: String, default: null },
    unmergedBranchHead: { type: String, default: null },
    conflictVersion: { type: Number, default: null },
  },
  {
    collection: 'githubSyncProjectStates',
    minimize: false,
    writeConcern: { w: 'majority' },
  }
)

export const GitHubSyncProjectStates = mongoose.model(
  'GitHubSyncProjectStates',
  GitHubSyncProjectStatesSchema
)

const exportClaimSchema = new Schema(
  {
    _id: { type: ObjectId, required: true },
    claimId: { type: String, required: true },
    userId: { type: ObjectId, required: true },
    repositoryName: { type: String, required: true },
    organization: String,
    startedAt: { type: Date, required: true },
  },
  {
    collection: 'githubSyncExportClaims',
    versionKey: false,
    writeConcern: { w: 'majority' },
  }
)

export const GitHubSyncExportClaims = mongoose.model(
  'GitHubSyncExportClaims',
  exportClaimSchema
)

const outgoingRefAuthoritySchema = new Schema(
  {
    ownerId: { type: String, required: true },
    ownershipRevision: { type: String, default: null },
    connectionGeneration: { type: String, required: true },
    installationId: { type: Number, required: true },
  },
  { _id: false }
)

const refUpdateIntentSchema = new Schema(
  {
    attemptId: { type: String, required: true },
    projectId: { type: String, required: true },
    linkId: { type: String, required: true },
    editorId: { type: String, required: true },
    expectedRevision: { type: String, required: true },
    repoId: { type: Number, required: true },
    ref: { type: String, required: true },
    expectedHead: { type: String, required: true },
    intendedHead: {
      type: String,
      required() {
        return !this.mixedIntentDigest
      },
    },
    mixedIntentDigest: { type: String, match: /^[0-9a-f]{64}$/ },
    mixedDispatchId: String,
    recoveryAuthority: outgoingRefAuthoritySchema,
    repoFullName: String,
    expectedVersion: Number,
    intendedVersion: Number,
  },
  { _id: false }
)

const refUpdateOutcomeSchema = new Schema(
  {
    intent: { type: refUpdateIntentSchema, required: true },
    outcome: {
      type: String,
      enum: ['confirmed', 'not-dispatched'],
      required: true,
    },
    finishedAt: { type: Date, required: true },
    settledByOwnerId: String,
  },
  { _id: false }
)

const personalAppendSchema = new Schema(
  {
    intentDigest: { type: String, required: true, match: /^[0-9a-f]{64}$/ },
    phase: {
      type: String,
      enum: ['prepared', 'dispatching', 'verified'],
      required: true,
    },
    ownerId: { type: String, required: true },
    ownershipRevision: { type: String, default: null },
    actorId: { type: String, required: true },
    connectionGeneration: { type: String, required: true },
    repoFullName: { type: String, required: true },
    storedRepoId: Number,
    repositoryNodeId: { type: String, required: true },
    refNodeId: { type: String, required: true },
    expectedHead: { type: String, required: true },
    expectedVersion: { type: Number, required: true },
    intendedVersion: { type: Number, required: true },
    expectedTreeOid: { type: String, required: true },
    snapshotDigest: { type: String, required: true, match: /^[0-9a-f]{64}$/ },
    commitOid: String,
  },
  { _id: false }
)

const personalMergeReservationSchema = new Schema(
  {
    attemptId: { type: String, required: true },
    projectId: { type: String, required: true },
    linkId: { type: String, required: true },
    append: personalAppendSchema,
  },
  { _id: false }
)

const personalAppendOutcomeSchema = new Schema(
  {
    attemptId: { type: String, required: true },
    projectId: { type: String, required: true },
    linkId: { type: String, required: true },
    intentDigest: { type: String, required: true, match: /^[0-9a-f]{64}$/ },
    outcome: {
      type: String,
      enum: ['confirmed', 'not-dispatched', 'effect-observed'],
      required: true,
    },
    commitOid: String,
    finishedAt: { type: Date, required: true },
  },
  { _id: false }
)

const refUpdateLedgerSchema = new Schema(
  {
    _id: { type: String, required: true },
    repoId: { type: Number, required: true },
    ref: { type: String, required: true },
    pending: refUpdateIntentSchema,
    pendingSince: Date,
    personal: personalMergeReservationSchema,
    lastOutcome: refUpdateOutcomeSchema,
    lastPersonalAppendOutcome: personalAppendOutcomeSchema,
  },
  {
    collection: 'githubSyncRefUpdateLedgers',
    autoCreate: false,
    versionKey: false,
    collation: { locale: 'simple' },
  }
)

export const GitHubSyncRefUpdateLedgers = mongoose.model(
  'GitHubSyncRefUpdateLedgers',
  refUpdateLedgerSchema
)
