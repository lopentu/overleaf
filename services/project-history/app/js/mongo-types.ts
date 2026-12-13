import { ObjectId } from 'mongodb'

export type ProjectHistoryFailure = {
  _id: ObjectId
  project_id: string
  attempts: number
  resyncAttempts: number
  resyncStartedAt: Date
  requestCount?: number
  history: FailureRecord[]
} & FailureRecord

type FailureRecord = ErrorRecord | SyncStartRecord

type ErrorRecord = {
  error: string
  stack: string
  queueSize: number
  ts: Date
}

type SyncStartRecord = {
  resyncStartedAt: Date
}

type ResyncStateSnapshot = {
  resyncProjectStructure: boolean
  resyncDocContents: string[]
  origin?: unknown
  hardResync?: boolean
  recoverCorruptedFiles?: boolean
}

export type ProjectHistorySyncDocument = Partial<ResyncStateSnapshot> & {
  project_id: ObjectId
  history: { syncState: ResyncStateSnapshot; timestamp: Date }[]
  resyncCount?: number
  resyncPendingSince?: Date
  lastUpdated?: Date
  expiresAt?: Date
  stuckClearCount?: number
  lastStuckClearAt?: Date
  lastStuckDocPaths?: string[]
}
