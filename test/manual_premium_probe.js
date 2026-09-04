// Manual diagnostic script - run against a real Daum Premium bike (TCP).
// Verifies the X00+S21+S23 fallback telemetry path (used when X70 is ACKed but never answered).
// Not part of the automated test suite. Usage: node test/manual_premium_probe.js

const DaumPremium = require('../USB/daumPremium');

async function tryCmd(label, fn) {
  const start = Date.now();
  try {
    const result = await fn();
    console.log(`OK   ${label} (${Date.now() - start}ms) ->`, result);
    return result;
  } catch (err) {
    console.log(`FAIL ${label} (${Date.now() - start}ms) ->`, err.message);
    return undefined;
  }
}

async function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function main() {
  const bike = new DaumPremium();

  await new Promise((resolve, reject) => {
    bike.emitter.once('connected', resolve);
    bike.emitter.once('error', reject);
    bike.open();
  });
  console.log('connected');

  await tryCmd('getControlData (X00)', () => bike.getControlData());
  await tryCmd('getCadence (S21)', () => bike.getCadence());
  await tryCmd('getPower (S23)', () => bike.getPower());
  await tryCmd('getTrainingDataFallback (X00+S21+S23 combined)', () => bike.getTrainingDataFallback());

  console.log('\nnow polling the fallback 5x, 1s apart (pedal now to see live rpm/speed):');
  for (let i = 1; i <= 5; i++) {
    await tryCmd(`fallback poll ${i}/5`, () => bike.getTrainingDataFallback());
    await sleep(1000);
  }

  bike.stop();
  process.exit(0);
}

main().catch((err) => {
  console.error('fatal:', err);
  process.exit(1);
});
