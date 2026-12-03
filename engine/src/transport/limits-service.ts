import type { ConnectRouter } from "@connectrpc/connect";
import { LimitsService } from "@spool/proto/spool/v1/limits_pb";
import type { Logger } from "pino";
import type { Sql } from "postgres";
import { z } from "zod";
import type { TaskNotifier } from "../services/notifier.js";
import { deleteConcurrencyLimit, setConcurrencyLimit } from "../store/limits.js";
import { name, parseOrThrow } from "./validation.js";

/** Far above any real limit; keeps the value a plain int. */
export const MAX_CONCURRENCY_LIMIT = 1_000_000;

const setSchema = z.object({
  key: name,
  maxRunning: z.number().int().min(1).max(MAX_CONCURRENCY_LIMIT),
});

const deleteSchema = z.object({ key: name });

export interface LimitsServiceDeps {
  readonly sql: Sql;
  readonly logger: Logger;
  /** A raised or removed limit can make queued runs claimable at once. */
  readonly notifier: TaskNotifier;
}

/** The operator's flow control (F10): concurrency limits by key. */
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
  });
}
