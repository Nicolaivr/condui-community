import { test } from 'node:test'
import assert from 'node:assert/strict'
import { saveBeforeLeavingProject } from '../communityProjectNavigation.ts'

test('waits for the project to save before allowing navigation', async () => {
  let finish
  const save = new Promise((resolve) => { finish = resolve })
  let settled = false
  const result = saveBeforeLeavingProject({
    hasUnsavedChanges: true, canEdit: true, confirmDiscard: () => false, save: () => save,
  }).then((value) => { settled = true; return value })
  await Promise.resolve()
  assert.equal(settled, false)
  finish()
  assert.equal(await result, true)
})

test('keeps navigation blocked when saving fails', async () => {
  await assert.rejects(saveBeforeLeavingProject({
    hasUnsavedChanges: true, canEdit: true, confirmDiscard: () => false,
    save: async () => { throw new Error('offline') },
  }), /offline/)
})

test('asks before discarding changes after losing the editing lock', async () => {
  let saved = false
  const options = {
    hasUnsavedChanges: true, canEdit: false,
    save: async () => { saved = true },
    confirmDiscard: () => false,
  }
  assert.equal(await saveBeforeLeavingProject(options), false)
  assert.equal(await saveBeforeLeavingProject({ ...options, confirmDiscard: () => true }), true)
  assert.equal(saved, false)
})
