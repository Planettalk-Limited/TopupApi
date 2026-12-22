import { Injectable, Logger } from '@nestjs/common'
import { RedisService } from './redis.service'

/**
 * Account lockout after repeated wrong passwords (added after the 22 Dec 2026 incident).
 * The per-address rate limit stops one address hammering; this stops slow guessing
 * against one account from many addresses.
 *
 * 5 wrong passwords lock the account for 15 minutes, 10 for an hour, 15 or more for a day.
 * The failure count lives for a day. A correct password or a password reset clears it.
 *
 * reserve() runs as one Redis script: it refuses if locked, otherwise counts the attempt
 * *before* the password is checked, so parallel guesses can't all slip past the limit.
 * If Redis is unreachable it lets the attempt through (the rate limit still applies)
 * rather than locking every account out.
 */
export const LOCK_AFTER = 5
const DAY_MS = 24 * 60 * 60 * 1000

export function lockMs(failures: number): number {
  if (failures < LOCK_AFTER) return 0
  if (failures < 2 * LOCK_AFTER) return 15 * 60 * 1000
  if (failures < 3 * LOCK_AFTER) return 60 * 60 * 1000
  return DAY_MS
}

// KEYS[1] = lock key, KEYS[2] = failure counter
// ARGV[1] = counter lifetime ms, ARGV[2] = lock-after, ARGV[3..5] = lock ms for tiers 1..3
const RESERVE = `
local ttl = redis.call('PTTL', KEYS[1])
if ttl > 0 then return {1, ttl} end
local n = redis.call('INCR', KEYS[2])
if n == 1 then redis.call('PEXPIRE', KEYS[2], ARGV[1]) end
local every = tonumber(ARGV[2])
if n % every == 0 then
  local tier = math.min(n / every, 3)
  redis.call('SET', KEYS[1], '1', 'PX', ARGV[2 + tier])
end
return {0, n}
`

export type Reservation = { locked: true; retryAfterMs: number } | { locked: false }

@Injectable()
export class LoginLockoutService {
  private readonly logger = new Logger(LoginLockoutService.name)

  constructor(private readonly redis: RedisService) {}

  private keys(scope: 'admin' | 'customer', email: string): [string, string] {
    const id = email.trim().toLowerCase()
    return [`login-lock:${scope}:${id}`, `login-fail:${scope}:${id}`]
  }

  async reserve(scope: 'admin' | 'customer', email: string): Promise<Reservation> {
    try {
      const [locked, value] = (await this.redis.client.eval(
        RESERVE,
        2,
        ...this.keys(scope, email),
        String(DAY_MS),
        String(LOCK_AFTER),
        String(lockMs(LOCK_AFTER)),
        String(lockMs(2 * LOCK_AFTER)),
        String(lockMs(3 * LOCK_AFTER)),
      )) as [number, number]
      if (locked === 1) {
        this.logger.warn(`Sign-in refused, ${scope} account locked (${Math.ceil(value / 60000)} min left)`)
        return { locked: true, retryAfterMs: value }
      }
      return { locked: false }
    } catch (err) {
      this.logger.warn(`Lockout check unavailable: ${(err as Error).message}`)
      return { locked: false }
    }
  }

  async clear(scope: 'admin' | 'customer', email: string): Promise<void> {
    try {
      await this.redis.client.del(...this.keys(scope, email))
    } catch (err) {
      this.logger.warn(`Lockout clear failed: ${(err as Error).message}`)
    }
  }
}

export const LOCKED_MESSAGE = 'Too many failed sign-in attempts. Try again later, or reset your password.'
