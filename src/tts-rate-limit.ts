/** Recognize an upstream HTTP 429 explicitly wrapped by Lumiverse's gateway. */
export function isTtsRateLimited(status: number, body: string): boolean {
  if (status === 429) return true
  if (status !== 502 && status !== 503) return false
  return /\b(?:openrouter|upstream|provider)\b[^\r\n]{0,300}\b(?:429|too many requests)\b/iu.test(body)
    || /\b(?:openrouter|upstream|provider)\b[^\r\n]{0,300}\brate limit exceeded\b/iu.test(body)
}
