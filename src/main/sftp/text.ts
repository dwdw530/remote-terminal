import iconv from 'iconv-lite'
import type { RemoteTextEol, RemoteTextEncoding } from '@shared/types'

export interface DecodedText {
  content: string
  encoding: RemoteTextEncoding
  eol: RemoteTextEol
  bom: boolean
}

/** Decodes a remote text file, honoring an explicit encoding or preferring UTF-8 with GBK fallback. */
export function decodeTextBuffer(
  buf: Buffer,
  preferredEncoding?: RemoteTextEncoding
): DecodedText {
  const hasUtf8Bom = buf.length >= 3 && buf[0] === 0xef && buf[1] === 0xbb && buf[2] === 0xbf
  const body = hasUtf8Bom ? buf.subarray(3) : buf
  let encoding: RemoteTextEncoding = 'utf8'
  let text: string
  if (preferredEncoding === 'gbk') {
    encoding = 'gbk'
    text = iconv.decode(buf, 'gbk')
  } else if (preferredEncoding === 'utf8') {
    encoding = 'utf8'
    text = body.toString('utf8')
  } else if (hasUtf8Bom) {
    text = body.toString('utf8')
  } else {
    try {
      text = new TextDecoder('utf-8', { fatal: true }).decode(body)
    } catch {
      encoding = 'gbk'
      text = iconv.decode(body, 'gbk')
    }
  }
  const eol: RemoteTextEol = text.includes('\r\n') ? 'crlf' : 'lf'
  const content = eol === 'crlf' ? text.replace(/\r\n/g, '\n') : text
  return { content, encoding, eol, bom: encoding === 'utf8' ? hasUtf8Bom : false }
}

/** Encodes editor text back to the requested encoding, newline style and BOM. */
export function encodeText(
  content: string,
  encoding: RemoteTextEncoding,
  eol: RemoteTextEol,
  bom: boolean
): Buffer {
  const normalized = content.replace(/\r\n/g, '\n')
  const bodyText = eol === 'crlf' ? normalized.replace(/\n/g, '\r\n') : normalized
  if (encoding === 'gbk') return iconv.encode(bodyText, 'gbk')
  const body = Buffer.from(bodyText, 'utf8')
  return bom && encoding === 'utf8'
    ? Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), body])
    : body
}
