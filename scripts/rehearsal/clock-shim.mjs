// Preloaded (node --import) into the app under test. Runs the app's whole notion of time faster:
// Date, setTimeout, setInterval and AbortSignal.timeout are scaled by the same factor, so every
// constant in the app (poll intervals, the 25s goal-revoke rule, backoff, timeouts) keeps its
// proportion to every other. It can also start the clock at another date, e.g. just before midnight.
// The application build itself is untouched.
//   REHEARSAL_CLOCK = "<real epoch ms>,<app epoch ms>,<rate>"
//     app time = app epoch + (real time - real epoch) * rate
const [realEpoch, appEpoch, rate] = (process.env.REHEARSAL_CLOCK || '0,0,1').split(',').map(Number);
const RealDate = Date;
const realNow = RealDate.now.bind(RealDate);
const now = () => Math.round(appEpoch + (realNow() - realEpoch) * rate);

globalThis.Date = class Date extends RealDate {
  constructor(...args) {
    if (args.length === 0) super(now());
    else super(...args);
  }
  static now() {
    return now();
  }
};

for (const name of ['setTimeout', 'setInterval']) {
  const real = globalThis[name];
  globalThis[name] = (fn, ms, ...args) => real(fn, (Number(ms) || 0) / rate, ...args);
}
const realTimeout = AbortSignal.timeout.bind(AbortSignal);
AbortSignal.timeout = (ms) => realTimeout(Math.max(1, Math.round(ms / rate)));
