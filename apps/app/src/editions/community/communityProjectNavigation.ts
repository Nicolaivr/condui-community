export async function saveBeforeLeavingProject(options: {
  hasUnsavedChanges: boolean
  canEdit: boolean
  confirmDiscard: () => boolean
  save: () => Promise<void>
}): Promise<boolean> {
  if (options.hasUnsavedChanges && !options.canEdit) return options.confirmDiscard()
  await options.save()
  return true
}
