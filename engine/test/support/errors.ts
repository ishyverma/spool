import { Code, ConnectError } from "@connectrpc/connect";

/** The ConnectError a call failed with; fails the test if it succeeded or failed otherwise. */
export async function connectErrorOf(call: Promise<unknown>): Promise<ConnectError> {
  const outcome: unknown = await call.then(
    () => undefined,
    (reason: unknown) => reason,
  );
  if (outcome instanceof ConnectError) return outcome;
  throw new Error(`expected a ConnectError, got ${String(outcome)}`);
}

/** "ok", or the Connect code the call failed with. */
export async function outcomeOf(call: Promise<unknown>): Promise<Code | "ok"> {
  try {
    await call;
    return "ok";
  } catch (error) {
    if (error instanceof ConnectError) return error.code;
    throw error;
  }
}
