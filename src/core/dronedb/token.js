// What WebSfM reads out of the Hub's session token. The signature is the server's to check:
// the claims only say whose token this is and until when, so a request is not sent for the
// wrong user. The user is the id in the name claim, never the user name, which can change.

const USER_ID_CLAIM = 'unique_name'

/** @returns {{ userId: string, expiresAt: number | null } | null} null for anything else than a user's token */
export function tokenClaims(token) {
  try {
    const parts = token.split('.')
    if (parts.length !== 3) return null
    const claims = JSON.parse(atob(parts[1].replace(/-/g, '+').replace(/_/g, '/')))
    const userId = claims?.[USER_ID_CLAIM]
    if (typeof userId !== 'string' || !userId) return null
    return { userId, expiresAt: Number.isFinite(claims.exp) ? claims.exp * 1000 : null }
  } catch {
    return null
  }
}
