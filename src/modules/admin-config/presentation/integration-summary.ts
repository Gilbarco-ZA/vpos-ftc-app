export type OverlaySummary = {
  key: string
  label: string
  detail?: string
  enabled: boolean
}

type OverlayRow = Record<string, unknown>

const value = (...values: unknown[]) =>
  values.find((item): item is string => typeof item === 'string' && item.trim().length > 0)?.trim() ?? ''

const acronyms = new Set(['api', 'pos', 'doms', 'jpl', 'fcc', 'ftc', 'pss', 'tcp', 'http', 'https', 'kra', 'tra', 'efd', 'vsdc', 'sdc', 'mqtt', 'qr', 'usb', 'ip', 'tls', 'xml', 'json'])

export function readableIntegrationName(identifier: string): string {
  return identifier
    .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
    .split(/[._\s-]+/)
    .filter(Boolean)
    .map((part) => acronyms.has(part.toLowerCase())
      ? part.toUpperCase()
      : part.charAt(0).toUpperCase() + part.slice(1))
    .join(' ')
}

export function summarizePlugin(row: OverlayRow, index: number): OverlaySummary {
  const process = value(row.process_type, row.processType)
  const name = value(row.plugin_name, row.pluginName, row.name)
  const processLabel = readableIntegrationName(process.replace(/^process[._-]/i, ''))
  return {
    key: JSON.stringify(['plugin', value(row.station_id, row.stationId), process, name, name && process ? null : value(row.id) || index]),
    label: readableIntegrationName(name) || processLabel || 'Unnamed plugin',
    detail: [process, name].filter(Boolean).join(' / ') || undefined,
    enabled: row.enabled === true,
  }
}

export function summarizeDevice(row: OverlayRow, index: number): OverlaySummary {
  const type = value(row.device_type, row.deviceType)
  const key = value(row.device_key, row.deviceKey)
  const name = value(row.name)
  return {
    key: JSON.stringify(['device', value(row.station_id, row.stationId), type, key, type && key ? null : value(row.id, row.deviceId) || index]),
    label: readableIntegrationName(name) || [type, key].filter(Boolean).map(readableIntegrationName).join(' – ') || 'Unnamed device',
    detail: [type, key].filter(Boolean).join(' / ') || undefined,
    enabled: row.enabled === true,
  }
}
