# 0006. Redis holds rate-limit counters only, and fails open

**Status:** Accepted

## Context
Login needs brute-force protection and withdrawals need a per-vendor cap.
Counters must be shared across API instances and expire on their own.

## Decision
Fixed-window counters in Redis via one Lua script (increment and expiry
atomically). Login: 5 attempts per 15 minutes per email and 30 per IP; a
successful login resets the email counter. Withdrawals: 10 per hour per vendor.
If Redis is unreachable the limiter lets requests through and logs it.
Nothing that affects balances is stored in Redis (see 0002).

## Consequences
- Losing Redis loses only counters; correctness of money never depends on it.
- Failing open means a Redis outage briefly removes brute-force protection.
  Password hashing (scrypt) keeps guessing slow, and readiness reports Redis
  so the outage is visible. A bank would fail closed for login; a marketplace
  that would rather not lock every vendor out chooses open.
- Fixed windows allow a burst at a window boundary; a sliding window would fix
  that if it ever matters.
