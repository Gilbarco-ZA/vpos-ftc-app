import { DOMParser } from '@xmldom/xmldom'

export type BorFuelSale = {
  entryNo: number
  detailNo: number
  xmlSequence: string
  systemNumber: string
  controllerStationId: string
  tillType: string
  fpId: number
  sequence: number
  serviceMode: number
  gradeId: number
  gradeOption: number
  amount: string
  volume: string
  unitPrice: string
  finishLocal: string
  finishToken: string
  errorText: string
}

type XmlElement = NonNullable<ReturnType<DOMParser['parseFromString']>['documentElement']>
const children = (node: XmlElement) =>
  Array.from(node.childNodes).filter((child): child is XmlElement => child.nodeType === 1)

const attr = (node: XmlElement, name: string) => String(node.getAttribute(name) ?? '').trim()
const required = (node: XmlElement, name: string) => {
  const value = attr(node, name)
  if (!value || value.length > 128) throw new Error('Missing or oversized BOR attribute: ' + name)
  return value
}
const integer = (node: XmlElement, name: string, max: number, min = 1) => {
  const value = required(node, name)
  const n = Number(value)
  if (!/^\d+$/.test(value) || !Number.isSafeInteger(n) || n < min || n > max) {
    throw new Error('Invalid BOR integer: ' + name)
  }
  return n
}
const decimal = (node: XmlElement, name: string, whole: number, fraction: number) => {
  const value = required(node, name)
  if (!new RegExp('^\\d{1,' + whole + '}(?:\\.\\d{1,' + fraction + '})?$').test(value)) {
    throw new Error('Invalid BOR decimal: ' + name)
  }
  return value
}
const timestamp = (node: XmlElement) => {
  const date = required(node, 'finish_date')
  const time = required(node, 'finish_time')
  const local = date + 'T' + time
  if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}$/.test(local)) {
    throw new Error('Invalid BOR finish timestamp')
  }
  const utc = new Date(local + 'Z')
  if (!Number.isFinite(utc.getTime()) || utc.toISOString().slice(0, 19) !== local) {
    throw new Error('Impossible BOR finish timestamp')
  }
  return { finishLocal: local, finishToken: local.replace(/\D/g, '') }
}

// Format 05, XML structure 1/version 2, as observed in the PSS site backup.
// Do not resolve the schemaLocation URL, DTDs or entities. Unknown structures
// remain in the durable inbox for review instead of being interpreted as sales.
export function parseBorFuelXml(xml: string): BorFuelSale[] {
  if (!xml || xml.length > 256 * 1024 || /<!\s*(?:DOCTYPE|ENTITY)/i.test(xml)) {
    throw new Error('Unsafe or oversized BOR XML')
  }
  const errors: string[] = []
  const doc = new DOMParser({
    errorHandler: (_level: string, message: string) => {
      // xmldom 0.9 emits a compatibility warning for the 0.8 callback.
      if (message === 'The `errorHandler` option has been deprecated, use `onError` instead!') return
      errors.push('parse issue')
    },
  }).parseFromString(xml, 'text/xml')
  const root = doc.documentElement
  if (errors.length || !root || root.nodeName !== 'bor_entries' ||
      attr(root, 'structure') !== '1' || attr(root, 'version') !== '2') {
    throw new Error('Unsupported or malformed BOR XML')
  }
  const systemNumber = required(root, 'system_number')
  const controllerStationId = required(root, 'station_id')
  const entries = children(root)
  if (!entries.length || entries.length > 100) throw new Error('Invalid BOR entry count')
  const sales: BorFuelSale[] = []
  for (const [entryIndex, entry] of entries.entries()) {
    if (entry.nodeName !== 'bor_entry') throw new Error('Unsupported BOR entry')
    const xmlSequence = required(entry, 'bor_seq_no')
    const parts = children(entry)
    const header = parts.filter((part) => part.nodeName === 'trans_header')
    const details = parts.filter((part) => part.nodeName === 'details_fuel')
    // Mixed non-fuel sales or unknown record types must not be partially imported.
    if (header.length !== 1 || !details.length || parts.length !== details.length + 1 ||
        integer(header[0], 'no_detail_records', 100) !== details.length) {
      throw new Error('Unsupported or incomplete BOR fuel detail set')
    }
    const tillType = required(header[0], 'till_type')
    const recordNumbers = new Set<number>()
    for (const detail of details) {
      const detailNo = integer(detail, 'record_no', 100)
      if (recordNumbers.has(detailNo)) throw new Error('Duplicate BOR detail number')
      recordNumbers.add(detailNo)
      const amount = decimal(detail, 'amount', 10, 2)
      const volume = decimal(detail, 'volume', 7, 3)
      const unitPrice = decimal(detail, 'price', 10, 6)
      if (Number(volume) <= 0 || Number(amount) <= 0 || Number(unitPrice) <= 0) {
        throw new Error('Nonpositive BOR fuel sale values')
      }
      sales.push({
        entryNo: entryIndex + 1, detailNo, xmlSequence, systemNumber,
        controllerStationId, tillType,
        fpId: integer(detail, 'fp_id', 99),
        sequence: integer(detail, 'trans_seq_no', 9999),
        serviceMode: integer(detail, 'sm_id', 99, 0),
        gradeId: integer(detail, 'grade_id', 99),
        gradeOption: integer(detail, 'grade_opt_no', 99),
        amount, volume, unitPrice, ...timestamp(detail),
        errorText: attr(detail, 'trans_error_text').slice(0, 128),
      })
      if (sales.length > 100) throw new Error('Too many BOR fuel details')
    }
  }
  return sales
}

export function borFinishIdentity(sale: BorFuelSale, mode: 'supervised' | 'unsupervised') {
  return 'finish:' + mode + ':' + sale.fpId + ':' +
    String(sale.sequence).padStart(4, '0') + ':' + sale.finishToken
}
