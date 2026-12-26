import { createHash } from 'crypto'
import ssh2 from 'ssh2'

const { utils } = ssh2

export interface HostKeyInfo {
  keyType: string
  fingerprint: string
}

/**
 * Computes the OpenSSH-style SHA256 fingerprint (e.g. "SHA256:abc...") and the
 * key type from the raw host key bytes ssh2 hands to hostVerifier.
 */
export function describeHostKey(key: Buffer): HostKeyInfo {
  const fingerprint = 'SHA256:' + createHash('sha256').update(key).digest('base64').replace(/=+$/, '')
  let keyType = 'unknown'
  try {
    const parsed = utils.parseKey(key)
    if (!(parsed instanceof Error)) keyType = parsed.type
  } catch {
    // Keep the generic type when parsing fails; the fingerprint is still valid.
  }
  return { keyType, fingerprint }
}
