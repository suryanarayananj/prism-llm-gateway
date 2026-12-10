import { config } from './config.js';
import { getDb, getMonthlyUsage, getUserById } from './db.js';
import { PrismError } from './errors.js';
import { estimatePromptTokens, tpmReserveForMessages } from './limiter.js';
import { computeCostUsd } from './metering.js';

/**
 * Current UTC year-month key, e.g. 2026-10.
 * @param {Date} [now]
 */
export function currentYearMonth(now = new Date()) {
  const y = now.getUTCFullYear();
  const m = String(now.getUTCMonth() + 1).padStart(2, '0');
  return `${y}-${m}`;
}

/**
 * Pure budget/cap gate (unit-testable). Throws PrismError when exhausted.
 * @param {object} opts
 */
export function assertLimits({
  spent,
  budgetUsd,
  tokensUsed,
  keyTokenCap = null,
  userTokenCap = null,
}) {
  const budget = Number(budgetUsd);
  if (Number.isFinite(budget) && spent >= budget) {
    throw new PrismError({
      statusCode: 402,
      type: 'budget_exceeded',
      message: `Monthly budget of $${budget} exhausted for this key`,
    });
  }

  if (keyTokenCap != null) {
    const cap = Number(keyTokenCap);
    if (Number.isFinite(cap) && tokensUsed >= cap) {
      throw new PrismError({
        statusCode: 402,
        type: 'budget_exceeded',
        message: `Token cap of ${cap} exhausted for this key`,
      });
    }
  }

  if (userTokenCap != null) {
    const userCap = Number(userTokenCap);
    if (Number.isFinite(userCap) && tokensUsed >= userCap) {
      throw new PrismError({
        statusCode: 402,
        type: 'budget_exceeded',
        message: `User token cap of ${userCap} exhausted`,
      });
    }
  }
}

/**
 * Reject if monthly dollar budget or token caps are already exhausted.
 * @param {object} keyRecord
 */
export function assertBudgetAndCaps(keyRecord) {
  const yearMonth = currentYearMonth();
  const usage = getMonthlyUsage(keyRecord.virtual_key, yearMonth);
  const spent = usage?.cost_usd ?? 0;
  const tokensUsed =
    (usage?.prompt_tokens ?? 0) + (usage?.completion_tokens ?? 0);

  let userTokenCap = null;
  if (keyRecord.user_id != null) {
    const user = getUserById(keyRecord.user_id);
    userTokenCap = user?.token_cap ?? null;
  }

  assertLimits({
    spent,
    budgetUsd: keyRecord.monthly_budget_usd,
    tokensUsed,
    keyTokenCap: keyRecord.token_cap,
    userTokenCap,
  });
}

/**
 * Worst-case hold for the models this request might call.
 * The first request can still cross a tiny budget; a second concurrent hold cannot.
 * @param {object[]} messages
 * @param {string[]} modelChain
 */
export function estimateHold(messages, modelChain) {
  const promptTokens = estimatePromptTokens(messages);
  const total = tpmReserveForMessages(messages);
  const completionTokens = Math.max(0, total - promptTokens);
  const models =
    Array.isArray(modelChain) && modelChain.length
      ? modelChain
      : Object.keys(config.modelPricing || {}).filter((name) => !name.startsWith('_'));
  let estimatedCost = 0;
  for (const model of models) {
    const cost = computeCostUsd(model, {
      prompt_tokens: promptTokens,
      completion_tokens: completionTokens,
    });
    if (cost > estimatedCost) {
      estimatedCost = cost;
    }
  }
  return {
    estimatedCost,
    estimatedTokens: promptTokens + completionTokens,
  };
}

function userTokenCapFor(keyRecord) {
  if (keyRecord.user_id == null) {
    return null;
  }
  const user = getUserById(keyRecord.user_id);
  return user?.token_cap ?? null;
}

/**
 * Atomically reject or hold estimated spend before the provider call.
 * @param {object} keyRecord
 * @param {{ estimatedCost: number, estimatedTokens: number }} hold
 */
function ensureUsageRow(database, virtualKey, yearMonth) {
  database
    .prepare(
      `INSERT INTO usage (
         virtual_key, year_month, requests, prompt_tokens,
         completion_tokens, cost_usd, cache_hits
       ) VALUES (?, ?, 0, 0, 0, 0, 0)
       ON CONFLICT(virtual_key, year_month) DO NOTHING`,
    )
    .run(virtualKey, yearMonth);
}

export function reserveBudgetAndCaps(keyRecord, hold) {
  const yearMonth = currentYearMonth();
  const estimatedCost = Math.max(0, Number(hold.estimatedCost) || 0);
  const estimatedTokens = Math.max(0, Math.floor(Number(hold.estimatedTokens) || 0));
  const database = getDb();
  database.exec('BEGIN IMMEDIATE');
  try {
    ensureUsageRow(database, keyRecord.virtual_key, yearMonth);
    const usage = database
      .prepare(
        `SELECT cost_usd, prompt_tokens, completion_tokens,
                reserved_cost_usd, reserved_tokens
         FROM usage WHERE virtual_key = ? AND year_month = ?`,
      )
      .get(keyRecord.virtual_key, yearMonth);
    const spent = Number(usage?.cost_usd || 0) + Number(usage?.reserved_cost_usd || 0);
    const tokensUsed =
      Number(usage?.prompt_tokens || 0) +
      Number(usage?.completion_tokens || 0) +
      Number(usage?.reserved_tokens || 0);
    assertLimits({
      spent,
      budgetUsd: keyRecord.monthly_budget_usd,
      tokensUsed,
      keyTokenCap: keyRecord.token_cap,
      userTokenCap: userTokenCapFor(keyRecord),
    });
    database
      .prepare(
        `UPDATE usage
         SET reserved_cost_usd = reserved_cost_usd + ?,
             reserved_tokens = reserved_tokens + ?
         WHERE virtual_key = ? AND year_month = ?`,
      )
      .run(estimatedCost, estimatedTokens, keyRecord.virtual_key, yearMonth);
    database.exec('COMMIT');
  } catch (err) {
    database.exec('ROLLBACK');
    throw err;
  }
  return { estimatedCost, estimatedTokens };
}

/**
 * @param {object} keyRecord
 * @param {{ estimatedCost: number, estimatedTokens: number }} hold
 * @param {object} actual
 */
export function settleBudgetReservation(keyRecord, hold, actual) {
  if (!keyRecord || !hold) {
    return;
  }
  const database = getDb();
  database.exec('BEGIN IMMEDIATE');
  try {
    ensureUsageRow(database, keyRecord.virtual_key, currentYearMonth());
    database
      .prepare(
        `UPDATE usage SET
           reserved_cost_usd = MAX(0, reserved_cost_usd - ?),
           reserved_tokens = MAX(0, reserved_tokens - ?),
           requests = requests + ?,
           prompt_tokens = prompt_tokens + ?,
           completion_tokens = completion_tokens + ?,
           cost_usd = cost_usd + ?,
           cache_hits = cache_hits + ?
         WHERE virtual_key = ? AND year_month = ?`,
      )
      .run(
        Math.max(0, Number(hold.estimatedCost) || 0),
        Math.max(0, Math.floor(Number(hold.estimatedTokens) || 0)),
        actual.requests ?? 1,
        Math.max(0, Math.floor(Number(actual.promptTokens) || 0)),
        Math.max(0, Math.floor(Number(actual.completionTokens) || 0)),
        Number(actual.costUsd) || 0,
        Math.max(0, Math.floor(Number(actual.cacheHits) || 0)),
        keyRecord.virtual_key,
        currentYearMonth(),
      );
    database.exec('COMMIT');
  } catch (err) {
    database.exec('ROLLBACK');
    throw err;
  }
}

/**
 * @param {object} keyRecord
 * @param {{ estimatedCost: number, estimatedTokens: number } | null} hold
 */
export function releaseBudgetReservation(keyRecord, hold) {
  if (!keyRecord || !hold) {
    return;
  }
  const database = getDb();
  database.exec('BEGIN IMMEDIATE');
  try {
    database
      .prepare(
        `UPDATE usage SET
           reserved_cost_usd = MAX(0, reserved_cost_usd - ?),
           reserved_tokens = MAX(0, reserved_tokens - ?)
         WHERE virtual_key = ? AND year_month = ?`,
      )
      .run(
        Math.max(0, Number(hold.estimatedCost) || 0),
        Math.max(0, Math.floor(Number(hold.estimatedTokens) || 0)),
        keyRecord.virtual_key,
        currentYearMonth(),
      );
    database.exec('COMMIT');
  } catch (err) {
    database.exec('ROLLBACK');
    throw err;
  }
}
