import { workflow } from "@spool/sdk";

/** The quickstart workflow: two steps around a sleep, so a restart mid-run is easy to try. */
export const hello = workflow("hello", async (ctx, input: { name: string }) => {
  const greeting = await ctx.step("greet", () => `Hello, ${input.name}!`);
  await ctx.sleep("5s"); // Stop the worker now and start it again: the run carries on.
  return ctx.step("farewell", () => `${greeting} Goodbye after a durable nap.`);
});
