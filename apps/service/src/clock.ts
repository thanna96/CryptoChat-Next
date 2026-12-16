/** The service clock in whole seconds. Tests and local development may shift it. */
export type Clock = {
  now(): number;
  /** Seconds added to the system time. */
  offset: number;
};

export function systemClock(offset = 0): Clock {
  return {
    offset,
    now() {
      return Math.floor(Date.now() / 1000) + this.offset;
    },
  };
}
