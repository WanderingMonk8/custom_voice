/** Download a snapshot of the current report without sending it to a server. */
export function downloadDebugReport(text: string, doc: Document, urlApi: Pick<typeof URL, 'createObjectURL' | 'revokeObjectURL'> = URL, defer: (callback: () => void) => void = callback => { setTimeout(callback, 60_000) }): boolean {
  if (!text.trim()) return false
  const url = urlApi.createObjectURL(new Blob([text], { type: 'text/plain;charset=utf-8' }))
  const link = doc.createElement('a')
  try {
    link.href = url
    link.download = 'chat-voice-debug-report.txt'
    link.hidden = true
    doc.body.appendChild(link)
    link.click()
  } finally {
    link.remove()
    // Let mobile browsers finish handing the URL to their download manager.
    defer(() => urlApi.revokeObjectURL(url))
  }
  return true
}
