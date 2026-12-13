// @ts-check
import mongodb from 'mongodb'

const { ObjectId } = mongodb

/** @param {string | {toString(): string}} userId */
export function namedEditorGenerationPath(userId) {
  return `namedEditorGenerations.${new ObjectId(userId.toString())}`
}
