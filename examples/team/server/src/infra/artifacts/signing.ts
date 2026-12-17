/** HMAC-signed, expiring content URL tokens (Web Crypto only). */
import { createHmac, timingSafeEqual } from 'node:crypto'

const encoder = new TextEncoder()

const b64url = (bytes: Uint8Array): string =>
  btoa(String.fromCharCode(...bytes))
    .replace(/\+/g, '-')
    .replace(/\//g, '_')
    .replace(/=+$/, '')

export const randomToken = (bytes = 16): string =>
  b64url(crypto.getRandomValues(new Uint8Array(bytes)))

export interface Signer {
  /** `<exp>.<sig>` for the payload, valid until `exp` (epoch ms, base36 in the token). */
  sign(payload: string, exp: number): Promise<string>
  /** True when the token matches the payload and has not expired. */
  verify(payload: string, token: string, now: number): Promise<boolean>
}

export function createSigner(secret: string): Signer {
  const key = crypto.subtle.importKey(
    'raw',
    encoder.encode(secret),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign'],
  )
  const mac = async (message: string): Promise<string> =>
    b64url(new Uint8Array(await crypto.subtle.sign('HMAC', await key, encoder.encode(message))))
  return {
    async sign(payload, exp) {
      return `${exp.toString(36)}.${await mac(`${payload}|${exp}`)}`
    },
    async verify(payload, token, now) {
      const dot = token.indexOf('.')
      if (dot < 1) return false
      const exp = Number.parseInt(token.slice(0, dot), 36)
      if (!Number.isFinite(exp) || exp < now) return false
      const expected = await mac(`${payload}|${exp}`)
      const given = token.slice(dot + 1)
      // constant-time compare
      let diff = expected.length ^ given.length
      for (let i = 0; i < Math.max(expected.length, given.length); i++) {
        diff |= (expected.charCodeAt(i) || 0) ^ (given.charCodeAt(i) || 0)
      }
      return diff === 0
    },
  }
}

/**
 * Signed read links of one artifact for people who are not signed in (a chat member the artifact
 * was made for). Synchronous so the share lookups stay synchronous. The token alphabet is
 * `[A-Za-z0-9_-]` like a share token: `rl_<artifactId>_<exp>_<iat>_<signature>` (times base36, ms).
 */
export const READ_LINK_PREFIX = 'rl_'

export interface ReadLinkToken {
  artifactId: string
  exp: number
  iat: number
}

export interface ReadLinkSigner {
  mint(artifactId: string, iat: number, exp: number): string
  /** The claims when the signature is right (expiry and revocation are the caller's to check). */
  parse(token: string): ReadLinkToken | undefined
}

export function createReadLinkSigner(secret: string): ReadLinkSigner {
  const mac = (message: string): string =>
    createHmac('sha256', `read-link|${secret}`)
      .update(message)
      .digest()
      .subarray(0, 16)
      .toString('base64url')
  return {
    mint(artifactId, iat, exp) {
      const head = `${artifactId}_${exp.toString(36)}_${iat.toString(36)}`
      return `${READ_LINK_PREFIX}${head}_${mac(head)}`
    },
    parse(token) {
      if (!token.startsWith(READ_LINK_PREFIX)) return undefined
      const parts = token.slice(READ_LINK_PREFIX.length).split('_')
      const [artifactId, expText, iatText, ...sig] = parts
      if (artifactId === undefined || expText === undefined || iatText === undefined)
        return undefined
      const given = sig.join('_')
      const expected = mac(`${artifactId}_${expText}_${iatText}`)
      const a = Buffer.from(given)
      const b = Buffer.from(expected)
      if (a.length !== b.length || !timingSafeEqual(a, b)) return undefined
      const exp = Number.parseInt(expText, 36)
      const iat = Number.parseInt(iatText, 36)
      if (!Number.isFinite(exp) || !Number.isFinite(iat)) return undefined
      return { artifactId, exp, iat }
    },
  }
}
