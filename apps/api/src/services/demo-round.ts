// No imports on purpose: scripts/seed.ts loads this file directly with Node's type stripping.

/** Name of the round opened by "รีเซ็ตข้อมูล demo" and by scripts/seed.ts (user-approved). */
export const DEMO_ROUND_NAME = 'รอบทดสอบ (Demo)';

const MINUTE = 60_000;

export type DemoRoundTimes = { opensAt: string; closesAt: string; announceAt: string; confirmDeadline: string };

/**
 * The demo round's schedule (user-confirmed): opens now, closes and announces +60 min,
 * confirm deadline +24 h. Shared by the demo reset route and the seed script.
 */
export function demoRoundTimes(now: number): DemoRoundTimes {
  return {
    opensAt: new Date(now).toISOString(),
    closesAt: new Date(now + 60 * MINUTE).toISOString(),
    announceAt: new Date(now + 60 * MINUTE).toISOString(),
    confirmDeadline: new Date(now + 24 * 60 * MINUTE).toISOString(),
  };
}
