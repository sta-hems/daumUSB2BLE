// Pure-function tests for the Daum Premium wire protocol (framing, checksum, escaping, X70/M70
// parsing) implemented in USB/daumPremium.js. No serial port / hardware needed.
//
// Run with:  node test/daumPremium_test_protocol.js

const assert = require('assert');
const { clampGear, clampVirtualGear, virtualGearCount, virtualRatio, virtualSpeed, buildMessage, checkSum, bin2esc, esc2bin, parseTrainingData, parseControlData, getPersonData } = require('../USB/daumPremium').utils;

let passed = 0;
function test(name, fn) {
  try {
    fn();
    passed++;
    console.log(`  ok - ${name}`);
  } catch (err) {
    console.error(`  FAIL - ${name}`);
    console.error('    ' + err.message);
    process.exitCode = 1;
  }
}

console.log('buildMessage / checkSum');

test('V00 (no payload) frames as 01 56 30 30 38 32 17', () => {
  const msg = buildMessage('V00', '');
  assert.deepStrictEqual(msg, [0x01, 0x56, 0x30, 0x30, 0x38, 0x32, 0x17]);
});

test('S20 with string payload "1" frames as 01 53 32 30 31 33 30 17', () => {
  const msg = buildMessage('S20', '1');
  assert.deepStrictEqual(msg, [0x01, 0x53, 0x32, 0x30, 0x31, 0x33, 0x30, 0x17]);
});

test('checkSum wraps at 100 (2-digit ASCII, zero-padded)', () => {
  // 'Z99' -> Z=90,9=57,9=57 sum=204, %100=4 -> "04"
  assert.strictEqual(checkSum([90, 57, 57], []), '04');
});

console.log('bin2esc / esc2bin');

test('bin2esc escapes all reserved framing bytes, esc2bin round-trips them', () => {
  const original = new Uint8Array([0x12, 0x22, 0x01, 0x17, 0x06, 0x15, 0x05, 0xff]);
  const escaped = bin2esc(original);
  assert.deepStrictEqual(
    Array.from(escaped),
    [0x22, 0x12, 0x22, 0x22, 0x22, 0x11, 0x22, 0x27, 0x22, 0x16, 0x22, 0x25, 0x05, 0xff]
  );
  const roundTripped = esc2bin(escaped);
  assert.deepStrictEqual(Array.from(roundTripped), Array.from(original));
});

console.log('parseTrainingData (X70)');

test('parses a normal (pedalling) frame', () => {
  const GS = String.fromCharCode(0x1d);
  const payload = ['120', '140', '5', '2.5', '1000', '90', '180', '10', '9', '20', '6', '1', '0'].join(GS);
  const data = parseTrainingData(payload);

  assert.strictEqual(data.time, 120);
  assert.strictEqual(data.heartrate, 140);
  assert.strictEqual(data.speed, 18); // 5 m/s * 3.6
  assert.strictEqual(data.slope, 2.5);
  assert.strictEqual(data.distanceInternal, 1000);
  assert.strictEqual(data.pedalRpm, 90);
  assert.strictEqual(data.power, 180);
  assert.strictEqual(data.gear, 5); // raw gear field 6 -> gear-1
  assert.strictEqual(data.isPedalling, true);
});

test('forces power/speed to 0 when not pedalling (rpm==0)', () => {
  const GS = String.fromCharCode(0x1d);
  // bike idles at ~25W / non-zero speed even with rpm==0 - must be zeroed
  const payload = ['60', '0', '3', '0', '500', '0', '25', '0', '0', '0', '0', '1', '0'].join(GS);
  const data = parseTrainingData(payload);

  assert.strictEqual(data.pedalRpm, 0);
  assert.strictEqual(data.isPedalling, false);
  assert.strictEqual(data.power, 0);
  assert.strictEqual(data.speed, 0);
});

console.log('parseControlData (X00 - fallback telemetry when X70 is unsupported)');

test('parses a live X00 frame (verified against real hardware)', () => {
  const GS = String.fromCharCode(0x1d);
  // captured from a real Daum Premium 8i: time=55s, dist=42m, idle otherwise
  const payload = ['55', '0', '0.00', '0.0', '42', ' '].join(GS);
  const data = parseControlData(payload);

  assert.strictEqual(data.time, 55);
  assert.strictEqual(data.heartrate, 0);
  assert.strictEqual(data.speed, 0);
  assert.strictEqual(data.slope, 0);
  assert.strictEqual(data.distanceInternal, 42);
});

test('converts pulse from 1/s to bpm', () => {
  const GS = String.fromCharCode(0x1d);
  const payload = ['10', '1.5', '2.00', '1.0', '100', ' '].join(GS);
  const data = parseControlData(payload);

  assert.strictEqual(data.heartrate, 90); // 1.5 Hz * 60
  assert.strictEqual(data.speed, 7.2); // 2 m/s * 3.6
});

console.log('getPersonData (M70 PERSON_SET)');

test('is 136 bytes with correct field offsets for a given user', () => {
  const buf = getPersonData({ sex: 'F', age: 40, length: 170, weight: 65 });
  assert.strictEqual(buf.length, 136);
  assert.strictEqual(buf.readInt32LE(112), 2); // female
  assert.strictEqual(buf.readInt32LE(116), 40);
  assert.strictEqual(buf.readInt32LE(120), 170);
  assert.strictEqual(buf.readFloatLE(124), 65);
  assert.strictEqual(buf.readFloatLE(128), 0);
  assert.strictEqual(buf.readUInt32LE(132), 1);
});

test('falls back to defaults for a missing/empty user', () => {
  const buf = getPersonData(undefined);
  assert.strictEqual(buf.readInt32LE(112), 1); // male (default)
  assert.strictEqual(buf.readInt32LE(116), 1); // age
  assert.strictEqual(buf.readInt32LE(120), 175); // length
  assert.strictEqual(buf.readFloatLE(124), 70); // weight
});

test('encodes the disabled-limit slope (-100) in every one of the 4 limit blocks', () => {
  const buf = getPersonData({});
  for (let i = 0; i < 4; i++) {
    const offset = i * 28 + 4; // speed(4) then slope(4)
    assert.strictEqual(buf.readFloatLE(offset), -100);
  }
});

console.log('virtual gearbox (1x12 gravel bike: 40 teeth chainring, 10-51 cassette)');

test('has 12 gears, ratio = chainring / cog', () => {
  assert.strictEqual(virtualGearCount(), 12);
  assert.ok(Math.abs(virtualRatio(1) - 40 / 51) < 1e-9);
  assert.ok(Math.abs(virtualRatio(7) - 40 / 21) < 1e-9);
  assert.ok(Math.abs(virtualRatio(12) - 4) < 1e-9);
});

test('speed per gear and cadence matches the agreed table (75 / 90 rpm)', () => {
  const near = (a, b) => Math.abs(a - b) < 0.06;
  assert.ok(near(virtualSpeed(75, 1), 7.4) && near(virtualSpeed(90, 1), 8.9));
  assert.ok(near(virtualSpeed(75, 7), 18.0) && near(virtualSpeed(90, 7), 21.6));
  assert.ok(near(virtualSpeed(75, 12), 37.8) && near(virtualSpeed(90, 12), 45.4));
});

test('a higher gear gives more speed at the same cadence', () => {
  for (let g = 1; g < 12; g++) assert.ok(virtualSpeed(80, g + 1) > virtualSpeed(80, g));
});

test('no cadence means no speed', () => {
  assert.strictEqual(virtualSpeed(0, 7), 0);
});

test('the virtual gear is limited to 1..12, junk falls back to the start gear 4', () => {
  assert.strictEqual(clampVirtualGear(0), 1);
  assert.strictEqual(clampVirtualGear(28), 12);
  assert.strictEqual(clampVirtualGear('9'), 9);
  assert.strictEqual(clampVirtualGear(undefined), 4);
});

test('the real gearbox keeps 1..28', () => {
  assert.strictEqual(clampGear(0), 1);
  assert.strictEqual(clampGear(99), 28);
  assert.strictEqual(clampGear('12'), 12);
});

console.log('SIM physics (FTMS wind resistance coefficient is already 0.5 * rho * CdA)');

const DaumSIM = require('../daumSIM');
const sim = new DaumSIM();

test('gear 1, 8 % grade, 75 rpm is about 160 W (92 kg, crr 0.004, cw 0.19)', () => {
  const w = sim.physics(0, 8, 0.004, 0.19, virtualSpeed(75, 1));
  assert.ok(w > 155 && w < 168, 'got ' + w);
});

test('gear 12, flat, 90 rpm is about 45 km/h and 440 W', () => {
  const speed = virtualSpeed(90, 12);
  const w = sim.physics(0, 0, 0.004, 0.19, speed);
  assert.ok(speed > 45 && speed < 46, 'speed ' + speed);
  assert.ok(w > 425 && w < 455, 'got ' + w);
});

test('air drag is cw * v^2 (no extra 0.5 / air density)', () => {
  const v = 10 / 0.2778; // 10 m/s in km/h
  const flatNoRoll = sim.physics(0, 0, 0, 0.19, v); // only drag: F * v / e
  const expected = (0.19 * 10 * 10 * 10) / 0.97;
  assert.ok(Math.abs(flatNoRoll - expected) < 0.5, `${flatNoRoll} vs ${expected}`);
});

console.log(`\n${passed} test(s) passed${process.exitCode ? ', SOME FAILED' : ''}`);
