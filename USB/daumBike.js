const EventEmitter = require('events').EventEmitter;
const fs = require('fs');
const config = require('yaml').parse(fs.readFileSync('config.yml', 'utf8'));
const Logger = require('../logger');
const DaumUSB = require('./daumUSB');
const DaumPremium = require('./daumPremium');

const logger = new Logger('daumBike.js');

/**
 * Facade exposing the same interface as daumUSB.js (open/start/stop/restart/setGear/setPower/
 * setProgram/setWattProfile + emitter 'data'/'raw'/'key'/'error'), backed by either the Classic
 * or the Premium protocol handler. config.bike.protocol selects 'classic' | 'premium' | 'auto'.
 * In 'auto' mode, Premium (V00) is probed first; on ACKTimeout/no response it falls back to Classic.
 */
class DaumBike {
  constructor() {
    this.emitter = new EventEmitter();
    this.backend = null;
    this.protocol = null;
  }

  open() {
    const configured = config.bike.protocol;

    // deferred so callers can attach listeners (e.g. 'protocol', 'data') right after open()
    // returns, before any of these synchronously emit their first events
    setImmediate(() => {
      if (config.mock.daumUSB) {
        // the built-in mock only simulates the Classic wire protocol
        this.useClassic();
        return;
      }

      if (configured === 'premium') {
        this.usePremium();
      } else if (configured === 'classic') {
        this.useClassic();
      } else {
        this.autoDetect();
      }
    });

    return this.emitter;
  }

  usePremium() {
    this.protocol = 'premium';
    this.backend = new DaumPremium();
    this.forwardEvents();
    this.emitter.emit('protocol', this.protocol);
    this.backend.emitter.once('connected', () => this.backend.start());
    this.backend.open();
  }

  useClassic() {
    this.protocol = 'classic';
    this.backend = new DaumUSB();
    this.forwardEvents();
    this.emitter.emit('protocol', this.protocol);
    this.backend.open();
  }

  forwardEvents() {
    ['data', 'raw', 'key', 'error'].forEach((evt) => {
      this.backend.emitter.on(evt, (payload) => this.emitter.emit(evt, payload));
    });
  }

  async autoDetect() {
    if (config.bike.transport === 'tcpip') {
      // Classic is serial-only - TCP/IP always implies Premium
      logger.info('autoDetect - tcpip transport configured, using Premium');
      this.usePremium();
      return;
    }

    logger.info('autoDetect - probing for Daum Premium (V00)...');
    const probe = new DaumPremium();

    try {
      await new Promise((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error('connect timeout')), config.intervals.openPort);
        probe.emitter.once('connected', () => {
          clearTimeout(timer);
          resolve();
        });
        probe.emitter.once('error', (err) => {
          clearTimeout(timer);
          reject(new Error(err));
        });
        probe.open();
      });

      await probe.getProtocolVersion();

      logger.info('autoDetect - Daum Premium detected');
      this.protocol = 'premium';
      this.backend = probe;
      this.forwardEvents();
      this.emitter.emit('key', '[daumBike.js] - Daum Premium detected');
      this.emitter.emit('protocol', this.protocol);
      probe.start();
    } catch (err) {
      logger.info('autoDetect - no Premium device detected (' + err.message + '), falling back to Classic');
      probe.stop();
      // give the serial port a moment to fully release before Classic reopens it
      setTimeout(() => this.useClassic(), 300);
    }
  }

  start() {
    this.safeCall('start');
  }

  stop() {
    this.safeCall('stop');
  }

  restart() {
    this.safeCall('restart');
  }

  setGear(gear) {
    this.safeCall('setGear', gear);
  }

  setPower(power) {
    this.safeCall('setPower', power);
  }

  setProgram(programID) {
    this.safeCall('setProgram', programID);
  }

  setWattProfile(profile) {
    this.safeCall('setWattProfile', profile);
  }

  // selectable gears {min, max}: the real 1..28, or the virtual gearbox of a Premium bike without gear support
  gearRange() {
    const range = { min: config.daumRanges.min_gear, max: config.daumRanges.max_gear };
    if (!this.backend || typeof this.backend.gearRange !== 'function') return range;

    try {
      return this.backend.gearRange();
    } catch (err) {
      logger.warn('gearRange failed: ' + err.message);
      return range;
    }
  }

  safeCall(method, arg) {
    if (!this.backend || typeof this.backend[method] !== 'function') return;

    try {
      const result = arg === undefined ? this.backend[method]() : this.backend[method](arg);
      if (result && typeof result.catch === 'function') {
        result.catch((err) => logger.warn(`${method} failed: ` + err.message));
      }
    } catch (err) {
      logger.warn(`${method} failed: ` + err.message);
    }
  }
}

module.exports = DaumBike;
