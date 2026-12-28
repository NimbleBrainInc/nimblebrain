/**
 * Spend accounts: what a run may spend, reserved as the run starts and debited
 * as it reports its model calls.
 *
 * Asserted at the run-start door (`Runtime.startRun`), so every source that
 * starts runs inherits it (ADR-0045). A run's description names a list of
 * accounts, each an opaque id the source chose, with a unit and the amount
 * remaining. The door keeps ONE live balance per id for as long as any run
 * naming it is in flight: the first run to name an id sets its unit and
 * balance, and every later run naming it draws on that same balance. The
 * balance is discarded when the last run naming the id ends; the source
 * re-issues the remaining amount on its next run, from the usage the run
 * reported.
 *
 * A run's calls never reach the door: they go from its agent to the model
 * gateway, which holds the run to a grant (ADR-0063). So each run reserves its
 * share of every account as a whole (`reserveRun`: the balance divided by the
 * runs that may share it, never more than is unreserved), that share becomes
 * the grant its credential carries, and each call the run reports is debited
 * (`debit`), drawing the reservation down; ending the run returns the rest.
 *
 * The door never interprets an id. Whether one stands for a batch, a task, or
 * a workspace is the source's knowledge, so nothing here branches on it.
 */

import { costBreakdown } from "../usage/cost.ts";
import type { TokenUsage, UsageRates } from "../usage/types.ts";

/** What an account is denominated in. */
export type SpendUnit = "usd" | "input_tokens" | "output_tokens";

/** One account a run names. */
export interface SpendAccount {
  /** Opaque, chosen by the source. Runs naming the same id share one balance. */
  id: string;
  unit: SpendUnit;
  /** The amount left, in `unit`. Read only from the first run to name `id`. */
  remaining: number;
  /**
   * The most runs that may draw on this account at once, as the source that
   * names it knows (a batch, its concurrency). Absent, no other run shares it.
   * Only a run reserved as a whole ({@link SpendHold.reserveRun}) reads it.
   */
  sharedBy?: number;
}

/**
 * How a model call is costed in each unit. `usd` debits with the run model's
 * rates, the same arithmetic as `costBreakdown`.
 */
export interface SpendPricing {
  rates: UsageRates | null;
  model: string;
}

/** The accounts one run holds open. */
export interface SpendHold {
  /**
   * Reserve this run's share of every account it names, for as long as the run
   * holds them, and answer the most tokens the run may spend, input and output
   * together: the least, over its accounts, of the account's balance divided by
   * `sharedBy` (and never more than is not already reserved), in tokens (a `usd` share priced at the model's
   * dearest per-token rate, and none at all on a model with no known rates).
   * The run's calls never reach the door (ADR-0063); its `debit`s draw the
   * reservation down as they spend.
   * Called at most once, before any `debit`. Answers `accountId`, the account
   * that set the grant, with it.
   */
  reserveRun(): { tokens: number; accountId?: string };
  /** Debit a call's actual usage from every account, drawing the run's reservation down. */
  debit(actual: TokenUsage): void;
  /**
   * Why this run's accounts stopped it at `accountId`: `reserved` when other
   * runs' reservations held what the run needed and the balance alone would
   * have paid (a share `reserveRun` cut below its part of the balance), else
   * `exhausted`. Decided when the refusal happens,
   * since what other runs reserve changes as they run and end.
   */
  stopOf(accountId: string): "exhausted" | "reserved";
  /**
   * Stop holding the accounts, releasing any outstanding reservation. The last
   * run to release an id discards its balance. Idempotent.
   */
  release(): void;
}

export interface SpendBalances {
  /** Hold `accounts` open for one run. */
  open(accounts: readonly SpendAccount[], pricing: SpendPricing): SpendHold;
  /** The live balance of `id` (reservations not subtracted), or undefined when no run in flight names it. */
  balance(id: string): number | undefined;
}

/**
 * What `usage` actually cost in `unit`. A `usd` amount on a model with no
 * known rates is 0, since nothing is known to have been charged.
 */
export function spendIn(unit: SpendUnit, usage: TokenUsage, pricing: SpendPricing): number {
  switch (unit) {
    case "input_tokens":
      return usage.inputTokens;
    case "output_tokens":
      return usage.outputTokens;
    case "usd":
      return pricing.rates ? costBreakdown(pricing.model, usage, pricing.rates).total : 0;
  }
}

/** Worst-case dollars per token, or null for a model with no known rates. */
type WorstRates = { input: number; output: number } | null;

/**
 * Worst-case dollars per input and per output token. Projected input is
 * priced at the dearest input-side rate (a cache write can bill above base
 * input), and output at the dearer of output and reasoning, so a call's
 * projection is never below what the same tokens can cost.
 */
function worstRates(rates: UsageRates): NonNullable<WorstRates> {
  // A longer prompt can move the call onto a dearer card, so every card counts.
  const cards = [rates, ...(rates.tiers ?? [])];
  return {
    input:
      Math.max(
        ...cards.map((c) => Math.max(c.input, c.cacheRead, c.cacheWrite5m, c.cacheWrite1h)),
      ) / 1e6,
    output: Math.max(...cards.map((c) => Math.max(c.output, c.reasoning ?? 0))) / 1e6,
  };
}

/**
 * The tokens, input and output together, that `amount` in `unit` pays for at
 * worst. A token count is itself; dollars buy tokens at the dearest per-token
 * rate, so no mix of input and output can cost more; a model with no known
 * rates buys none.
 */
function tokensFor(unit: SpendUnit, amount: number, rates: WorstRates): number {
  switch (unit) {
    case "input_tokens":
    case "output_tokens":
      return Math.floor(amount);
    case "usd": {
      if (!rates) return 0;
      const dearest = Math.max(rates.input, rates.output);
      return dearest > 0 ? Math.floor(amount / dearest) : Number.POSITIVE_INFINITY;
    }
  }
}

interface Live {
  unit: SpendUnit;
  balance: number;
  /** Outstanding reservations of every run in flight against this id. */
  reserved: number;
  holders: number;
}

/** Create the per-process store of live balances. */
export function createSpendBalances(): SpendBalances {
  const live = new Map<string, Live>();

  return {
    open(accounts, pricing) {
      // One entry per id, even if a run names an id twice.
      const ids: string[] = [];
      for (const account of accounts) {
        if (ids.includes(account.id)) continue;
        ids.push(account.id);
        const entry = live.get(account.id);
        if (entry) entry.holders++;
        else {
          live.set(account.id, {
            unit: account.unit,
            balance: account.remaining,
            reserved: 0,
            holders: 1,
          });
        }
      }
      const rates = pricing.rates ? worstRates(pricing.rates) : null;
      // This run's whole-run reservation per id (`reserveRun`), drawn down by
      // each debit and returned at release.
      const runReservation = new Map<string, number>();
      const sharedBy = new Map<string, number>();
      // Accounts whose refusal (a call's, or a cut share) other runs' reservations caused.
      const reservedOut = new Set<string>();
      for (const account of accounts) {
        if (account.sharedBy !== undefined && account.sharedBy >= 1) {
          sharedBy.set(account.id, Math.max(sharedBy.get(account.id) ?? 1, account.sharedBy));
        }
      }
      let released = false;

      return {
        reserveRun() {
          let grant = Number.POSITIVE_INFINITY;
          let accountId: string | undefined;
          for (const id of ids) {
            const entry = live.get(id)!;
            // Each of the runs that may share the account gets the same share
            // of its balance, never more than is not already reserved.
            const part = entry.balance / (sharedBy.get(id) ?? 1);
            const share = Math.max(0, Math.min(part, entry.balance - entry.reserved));
            if (share < part) reservedOut.add(id);
            entry.reserved += share;
            runReservation.set(id, (runReservation.get(id) ?? 0) + share);
            const tokens = tokensFor(entry.unit, share, rates);
            if (tokens < grant) {
              grant = tokens;
              accountId = id;
            }
          }
          return accountId === undefined ? { tokens: grant } : { tokens: grant, accountId };
        },
        debit(actual) {
          for (const id of ids) {
            const entry = live.get(id)!;
            const cost = spendIn(entry.unit, actual, pricing);
            entry.balance -= cost;
            const held = runReservation.get(id);
            if (held) {
              const drawn = Math.min(held, cost);
              entry.reserved -= drawn;
              runReservation.set(id, held - drawn);
            }
          }
        },
        stopOf: (accountId) => (reservedOut.has(accountId) ? "reserved" : "exhausted"),
        release() {
          if (released) return;
          released = true;
          for (const [id, amount] of runReservation) live.get(id)!.reserved -= amount;
          runReservation.clear();
          for (const id of ids) {
            const entry = live.get(id)!;
            if (--entry.holders === 0) live.delete(id);
          }
        },
      };
    },
    balance: (id) => live.get(id)?.balance,
  };
}
