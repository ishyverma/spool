/**
 * The longest a run may sleep. A sleeping run holds only a row in waits, so the bound is not
 * about cost: a sleep longer than a year is almost certainly a bug, such as a unit mistake
 * or a wake date computed wrongly, and is better refused than parked for decades.
 */
export const MAX_SLEEP_MS = 365 * 24 * 60 * 60 * 1000;
