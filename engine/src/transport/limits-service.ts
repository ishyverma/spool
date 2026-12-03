import type { ConnectRouter } from "@connectrpc/connect";
import { LimitsService } from "@spool/proto/spool/v1/limits_pb";
import type { Logger } from "pino";
import type { Sql } from "postgres";
import { z } from "zod";
import type { TaskNotifier } from "../services/notifier.js";
import {
  deleteConcurrencyLimit,
  deleteRateLimit,
  setConcurrencyLimit,
  setRateLimit,
} from "../store/limits.js";
import { name, parseOrThrow } from "./validation.js";

/** Far above any real limit; keeps the value a plain int. */
export const MAX_CONCURRENCY_LIMIT = 1_000_000;

const setSchema = z.object({
  key: name,
  maxRunning: z.number().int().min(1).max(MAX_CONCURRENCY_LIMIT),
});

const deleteSchema = z.object({ key: name });

/** Far above any real burst or rate; keeps the numbers plain. */
export const MAX_RATE = 1_000_000;

const setRateSchema = z.object({
  key: name,
  capacity: z.number().int().min(1).max(MAX_RATE),
  refillPerSecond: z.number().positive().max(MAX_RATE),
});

export interface LimitsServiceDeps {
  readonly sql: Sql;
  readonly logger: Logger;
  /** A raised or removed limit can make queued runs claimable at once. */
  readonly notifier: TaskNotifier;
}

/** The operator's flow control: concurrency limits (F10) and rate limits (F11) by key. */
export function registerLimitsService(router: ConnectRouter, deps: LimitsServiceDeps): void {
  router.service(LimitsService, {
    async setConcurrencyLimit(request) {
      const { key, maxRunning } = parseOrThrow(setSchema, {
        key: request.key,
        maxRunning: request.maxRunning,
      });
      await setConcurrencyLimit(deps.sql, key, maxRunning);
      deps.notifier.claimableAnywhere();
      deps.logger.info({ key, maxRunning }, "concurrency limit set");
      return {};
    },
    async deleteConcurrencyLimit(request) {
      const { key } = parseOrThrow(deleteSchema, { key: request.key });
      const deleted = await deleteConcurrencyLimit(deps.sql, key);
      if (deleted) {
        deps.notifier.claimableAnywhere();
        deps.logger.info({ key }, "concurrency limit removed");
      }
      return { deleted };
    },
    async setRateLimit(request) {
      const { key, capacity, refillPerSecond } = parseOrThrow(setRateSchema, {
        key: request.key,
        capacity: request.capacity,
        refillPerSecond: request.refillPerSecond,
      });
      await setRateLimit(deps.sql, key, capacity, refillPerSecond);
      deps.logger.info({ key, capacity, refillPerSecond }, "rate limit set");
      return {};
    },
    async deleteRateLimit(request) {
      const { key } = parseOrThrow(deleteSchema, { key: request.key });
      const deleted = await deleteRateLimit(deps.sql, key);
      if (deleted) deps.logger.info({ key }, "rate limit removed");
      return { deleted };
    },
  });
}
