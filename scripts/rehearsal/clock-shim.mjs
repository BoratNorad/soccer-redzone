// Preloaded (node --import) into the app under test by scenarios that need a different wall
// clock: crossing midnight, or skipping quiet minutes between two events. Only Date is shifted;
// timers keep real time, and the application build itself is untouched.
//   REHEARSAL_CLOCK_OFFSET_MS   initial shift
//   REHEARSAL_CLOCK_RATE        how fast the clock runs (default 1)
//   IPC message {clockAddMs}    move the clock forward while running
let offset = Number(process.env.REHEARSAL_CLOCK_OFFSET_MS) || 0;
const RealDate = Date;
const rate = Number(process.env.REHEARSAL_CLOCK_RATE) || 1;
const began = RealDate.now();
const realNow = () => began + Math.round((RealDate.now() - began) * rate);

class ShiftedDate extends RealDate {
  constructor(...args) {
    if (args.length === 0) super(realNow() + offset);
    else super(...args);
  }
  static now() {
    return realNow() + offset;
  }
}
globalThis.Date = ShiftedDate;

process.on('message', (m) => {
  if (m && typeof m.clockAddMs === 'number') offset += m.clockAddMs;
});
process.channel?.unref(); // the IPC channel must not keep the app alive on SIGTERM
