import type { Redis } from "ioredis";
import { inject, injectable } from "tsyringe";
import cfg from "../../../../global/environment.config.js";
import { MINUTE } from "../../../../global/constants/time.js";
import { IOCTokens } from "../../../../global/constants/ioc-tokens.js";
import type {
  QuotaLimitName,
  QuotaReserveResult,
  QuotaUsageSnapshot,
} from "../../../../data/models/quota/quota.types.js";
import type { ApiKeyLimits } from "../../../../data/models/api-key/api-key.types.js";
import type { IQuotaStore } from "../contracts/quota-store.contract.js";
import {
  getQuotaPeriods,
  getQuotaResetTimes,
  TPM_WINDOW_MS,
} from "../quota-periods.js";

const LIMIT_NAMES: QuotaLimitName[] = ["tpm", "daily", "weekly", "monthly"];
const LEASE_MAX_MS = 30 * MINUTE;

/*
 * Reserve: KEYS 1 reservation hash, 2 TPM sorted set, 3 daily counter,
 * 4 weekly counter, 5 monthly counter, 6 member lease sorted set.
 * ARGV 1 now ms, 2 window ms, 3 tokens, 4 reservation id, 5 TPM limit,
 * 6 daily limit, 7 weekly limit, 8 monthly limit, 9 daily reset ms,
 * 10 weekly reset ms, 11 monthly reset ms, 12 max concurrent,
 * 13 lease max ms, 14 key id, 15 member id.
 * Returns {"CONCURRENCY", retryMs}, {"LIMITED", blockedCsv, retryMs}, or {"RESERVED"}.
 * The whole script is atomic, so no other request can interleave between check and reserve.
 */
const RESERVE_SCRIPT = `
local now = tonumber(ARGV[1])
local window = tonumber(ARGV[2])
local tokens = tonumber(ARGV[3])
local maxConcurrent = tonumber(ARGV[12])
local leaseMaxMs = tonumber(ARGV[13])

redis.call('ZREMRANGEBYSCORE', KEYS[6], '-inf', now - leaseMaxMs)
if redis.call('ZCARD', KEYS[6]) >= maxConcurrent then
  return {'CONCURRENCY', '2000'}
end

redis.call('ZREMRANGEBYSCORE', KEYS[2], '-inf', now - window)
local events = redis.call('ZRANGE', KEYS[2], 0, -1, 'WITHSCORES')
local tpmUsed = 0
for i = 1, #events, 2 do
  tpmUsed = tpmUsed + tonumber(string.match(events[i], '|(%d+)$'))
end

local dailyUsed = tonumber(redis.call('GET', KEYS[3]) or '0')
local weeklyUsed = tonumber(redis.call('GET', KEYS[4]) or '0')
local monthlyUsed = tonumber(redis.call('GET', KEYS[5]) or '0')

local blocked = {}
local waitMs = 0

if tpmUsed + tokens > tonumber(ARGV[5]) then
  local needed = tpmUsed + tokens - tonumber(ARGV[5])
  local freed = 0
  for i = 1, #events, 2 do
    freed = freed + tonumber(string.match(events[i], '|(%d+)$'))
    if freed >= needed then
      local wait = tonumber(events[i + 1]) + window - now
      if wait > waitMs then waitMs = wait end
      break
    end
  end
  table.insert(blocked, 'tpm')
end

if dailyUsed + tokens > tonumber(ARGV[6]) then
  local wait = tonumber(ARGV[9]) - now
  if wait > waitMs then waitMs = wait end
  table.insert(blocked, 'daily')
end

if weeklyUsed + tokens > tonumber(ARGV[7]) then
  local wait = tonumber(ARGV[10]) - now
  if wait > waitMs then waitMs = wait end
  table.insert(blocked, 'weekly')
end

if monthlyUsed + tokens > tonumber(ARGV[8]) then
  local wait = tonumber(ARGV[11]) - now
  if wait > waitMs then waitMs = wait end
  table.insert(blocked, 'monthly')
end

if #blocked > 0 then
  if waitMs < 1000 then waitMs = 1000 end
  return {'LIMITED', table.concat(blocked, ','), string.format('%d', math.ceil(waitMs))}
end

redis.call('INCRBY', KEYS[3], tokens)
redis.call('EXPIREAT', KEYS[3], math.floor(tonumber(ARGV[9]) / 1000) + 172800)
redis.call('INCRBY', KEYS[4], tokens)
redis.call('EXPIREAT', KEYS[4], math.floor(tonumber(ARGV[10]) / 1000) + 172800)
redis.call('INCRBY', KEYS[5], tokens)
redis.call('EXPIREAT', KEYS[5], math.floor(tonumber(ARGV[11]) / 1000) + 172800)

local member = ARGV[4] .. '|' .. ARGV[3]
redis.call('ZADD', KEYS[2], ARGV[1], member)
redis.call('PEXPIRE', KEYS[2], 120000)
redis.call('ZADD', KEYS[6], ARGV[1], ARGV[4])
redis.call('PEXPIRE', KEYS[6], leaseMaxMs)

redis.call('HSET', KEYS[1],
  'status', 'RESERVED', 'reserved', ARGV[3], 'at', ARGV[1], 'member', member,
  'tpm', KEYS[2], 'daily', KEYS[3], 'weekly', KEYS[4], 'monthly', KEYS[5],
  'lease', KEYS[6])
redis.call('PEXPIRE', KEYS[1], 7200000)
return {'RESERVED'}
`;

/*
 * Finalize: KEYS 1 reservation hash.
 * ARGV 1 now ms, 2 window ms, 3 mode (SETTLED | CHARGED_ESTIMATE | RELEASED),
 * 4 actual tokens, 5 reservation id.
 * Runs once per reservation. A second call returns ALREADY_FINALIZED.
 */
const FINALIZE_SCRIPT = `
local reservation = KEYS[1]
if redis.call('EXISTS', reservation) == 0 then return {'NOT_FOUND'} end
if redis.call('HGET', reservation, 'status') ~= 'RESERVED' then
  return {'ALREADY_FINALIZED'}
end

local now = tonumber(ARGV[1])
local window = tonumber(ARGV[2])
local mode = ARGV[3]
local actualText = ARGV[4]
local rid = ARGV[5]

local reserved = tonumber(redis.call('HGET', reservation, 'reserved'))
local tpm = redis.call('HGET', reservation, 'tpm')
local member = redis.call('HGET', reservation, 'member')
local at = tonumber(redis.call('HGET', reservation, 'at'))

if mode == 'SETTLED' or mode == 'RELEASED' then
  local delta = 0
  if mode == 'RELEASED' then
    delta = -reserved
  else
    delta = tonumber(actualText) - reserved
  end

  if delta ~= 0 then
    for _, field in ipairs({'daily', 'weekly', 'monthly'}) do
      local counter = redis.call('HGET', reservation, field)
      if redis.call('EXISTS', counter) == 1 then
        redis.call('INCRBY', counter, delta)
      end
    end
  end

  redis.call('ZREM', tpm, member)
  if mode == 'SETTLED' and tonumber(actualText) > 0 and at > now - window then
    redis.call('ZADD', tpm, at, rid .. '|' .. actualText)
  end
end

redis.call('ZREM', redis.call('HGET', reservation, 'lease'), rid)
redis.call('HSET', reservation, 'status', mode, 'completedAt', ARGV[1])
return {mode}
`;

interface QuotaRedisCommands {
  quotaReserve(...args: (string | number)[]): Promise<string[]>;
  quotaFinalize(...args: (string | number)[]): Promise<string[]>;
}

function tokensFromMember(member: string): number {
  return Number(member.slice(member.lastIndexOf("|") + 1));
}

@injectable()
export class QuotaStoreAdapter implements IQuotaStore {
  private readonly redis: Redis & QuotaRedisCommands;

  constructor(@inject(IOCTokens.RedisClient) redis: Redis) {
    redis.defineCommand("quotaReserve", {
      numberOfKeys: 6,
      lua: RESERVE_SCRIPT,
    });
    redis.defineCommand("quotaFinalize", {
      numberOfKeys: 1,
      lua: FINALIZE_SCRIPT,
    });

    this.redis = redis as Redis & QuotaRedisCommands;
  }

  async reserve(params: {
    now: Date;
    keyId: string;
    memberId: string;
    limits: ApiKeyLimits;
    reservedTokens: number;
    reservationId: string;
  }): Promise<QuotaReserveResult> {
    const { now, keyId, memberId, limits, reservedTokens, reservationId } =
      params;

    const limitValues: Record<QuotaLimitName, number> = {
      tpm: limits.tokensPerMinute,
      daily: limits.dailyTokens,
      weekly: limits.weeklyTokens,
      monthly: limits.monthlyTokens,
    };

    const exceededLimits = LIMIT_NAMES.filter(
      (name) => reservedTokens > limitValues[name],
    );

    if (exceededLimits.length > 0) {
      return {
        type: "REQUEST_TOO_LARGE",
        maximumReservationTokens: Math.min(...Object.values(limitValues)),
        exceededLimits,
      };
    }

    const periods = getQuotaPeriods(now);
    const resets = getQuotaResetTimes(now);
    const counterBase = `gw:quota:${keyId}`;
    const nowMs = now.getTime();

    const reply = await this.redis.quotaReserve(
      `gw:res:${reservationId}`,
      `${counterBase}:tpm`,
      `${counterBase}:d:${periods.daily}`,
      `${counterBase}:w:${periods.weekly}`,
      `${counterBase}:m:${periods.monthly}`,
      `gw:lease:${memberId}`,
      nowMs,
      TPM_WINDOW_MS,
      reservedTokens,
      reservationId,
      limits.tokensPerMinute,
      limits.dailyTokens,
      limits.weeklyTokens,
      limits.monthlyTokens,
      resets.dailyResetAt,
      resets.weeklyResetAt,
      resets.monthlyResetAt,
      cfg.MEMBER_MAX_CONCURRENT_REQUESTS,
      LEASE_MAX_MS,
      keyId,
      memberId,
    );

    const [outcome, detail, retryMs] = reply;

    if (outcome === "RESERVED") {
      return {
        type: "RESERVED",
        reservation: {
          keyId,
          periods,
          memberId,
          reservedTokens,
          completedAt: null,
          id: reservationId,
          actualTokens: null,
          status: "RESERVED",
          reservedAt: new Date(nowMs),
        },
      };
    }

    if (outcome === "LIMITED") {
      return {
        type: "LIMITED",
        blockedLimits: detail.split(",") as QuotaLimitName[],
        retryAfterSeconds: Math.max(1, Math.ceil(Number(retryMs) / 1_000)),
      };
    }

    if (outcome === "CONCURRENCY") {
      return {
        type: "CONCURRENCY_LIMITED",
        retryAfterSeconds: Math.max(1, Math.ceil(Number(detail) / 1_000)),
      };
    }

    throw new Error(`Unexpected quota reserve reply: ${outcome}`);
  }

  settle(params: {
    completedAt: Date;
    actualTokens: number;
    reservationId: string;
  }): Promise<boolean> {
    return this.finalize({ mode: "SETTLED", ...params });
  }

  settleEstimate(params: {
    completedAt: Date;
    reservationId: string;
  }): Promise<boolean> {
    return this.finalize({ mode: "CHARGED_ESTIMATE", ...params });
  }

  release(params: {
    completedAt: Date;
    reservationId: string;
  }): Promise<boolean> {
    return this.finalize({ mode: "RELEASED", ...params });
  }

  async getCurrentUsage(params: {
    now: Date;
    keyId: string;
  }): Promise<QuotaUsageSnapshot> {
    const periods = getQuotaPeriods(params.now);
    const counterBase = `gw:quota:${params.keyId}`;
    const tpmKey = `${counterBase}:tpm`;

    const replies = await this.redis
      .multi()
      .zremrangebyscore(tpmKey, "-inf", params.now.getTime() - TPM_WINDOW_MS)
      .zrange(tpmKey, 0, -1, "WITHSCORES")
      .get(`${counterBase}:d:${periods.daily}`)
      .get(`${counterBase}:w:${periods.weekly}`)
      .get(`${counterBase}:m:${periods.monthly}`)
      .exec();

    if (!replies) {
      throw new Error("Quota usage read was discarded");
    }

    for (const [error] of replies) {
      if (error) {
        throw error;
      }
    }

    // ZRANGE WITHSCORES returns [member, score, member, score, ...] in ascending score order.
    const events = replies[1][1] as string[];
    let tokensPerMinute = 0;

    for (let index = 0; index < events.length; index += 2) {
      tokensPerMinute += tokensFromMember(events[index]);
    }

    const oldestScore = events.length >= 2 ? Number(events[1]) : null;

    return {
      tokensPerMinute,
      dailyTokens: Number(replies[2][1] ?? 0),
      weeklyTokens: Number(replies[3][1] ?? 0),
      monthlyTokens: Number(replies[4][1] ?? 0),
      nextTpmTokenExpiryAt:
        oldestScore === null ? null : new Date(oldestScore + TPM_WINDOW_MS),
    };
  }

  private async finalize(params: {
    mode: "SETTLED" | "CHARGED_ESTIMATE" | "RELEASED";
    completedAt: Date;
    reservationId: string;
    actualTokens?: number;
  }): Promise<boolean> {
    const reply = await this.redis.quotaFinalize(
      `gw:res:${params.reservationId}`,
      params.completedAt.getTime(),
      TPM_WINDOW_MS,
      params.mode,
      params.actualTokens ?? 0,
      params.reservationId,
    );

    return reply[0] === params.mode;
  }
}
