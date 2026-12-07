const asRecord = (value: unknown): Record<string, unknown> | undefined =>
  typeof value === 'object' && value !== null
    ? (value as Record<string, unknown>)
    : undefined

const nonEmptyText = (value: unknown): string | undefined =>
  typeof value === 'string' && value.trim() ? value.trim() : undefined

export function verificationResponseError(
  response: Pick<Response, 'ok' | 'status'>,
  body: unknown,
  context: string,
): string | null {
  const envelope = asRecord(body)
  if (response.ok && envelope?.ok !== false && envelope?.success !== false) {
    return null
  }

  const error = asRecord(envelope?.error)
  const message =
    nonEmptyText(error?.message) ??
    nonEmptyText(envelope?.error) ??
    nonEmptyText(envelope?.message)
  const status = response.ok ? '' : ` (HTTP ${response.status})`
  return `${context}${status}${message ? `: ${message}` : ''}`
}
