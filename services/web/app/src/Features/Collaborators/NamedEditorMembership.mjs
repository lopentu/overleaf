// @ts-check
import mongodb from 'mongodb-legacy'

const { ObjectId } = mongodb

/** @param {string | {toString(): string}} userId */
export function namedEditorGenerationPath(userId) {
  return `namedEditorGenerations.${new ObjectId(userId.toString())}`
}
