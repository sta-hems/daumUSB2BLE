const EventEmitter = require('events').EventEmitter;
const { SerialPort } = require('serialport');
const net = require('net');
const fs = require('fs');
const config = require('yaml').parse(fs.readFileSync('config.yml', 'utf8'));
const Logger = require('../logger');
const DaumSIM = require('../daumSIM');

const logger = new Logger('daumPremium.js');
const daumSIM = new DaumSIM();

// Daum Premium (SP-KOMM-PM1) framing bytes
const SOH = 0x01;
const ETB = 0x17;
const ACK = 0x06;
const NAK = 0x15;
const GS = 0x1D;
const GS_CHAR = String.fromCharCode(GS);

const ReservedCommands = {
  PERSON_SET: 7,
};

const RECONNECT_INTERVAL_MS = config.premium.reconnectInterval || 5000;
const CONNECT_TIMEOUT_MS = 8000;
const TCP_ACK_TIMEOUT_MS = 4000;
const MAX_ACK_FAILURES = 2; // consecutive polls without any ACK before the link is considered dead

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/* ---------------------------- wire-level utils (SP-KOMM-PM1 §2 / incyclist premium/utils.ts) ---------------------------- */

function getAsciiArrayFromStr(str) {
  if (str === undefined || str === null) return undefined;
  const result = [];
  for (let i = 0; i < str.length; i++) result.push(str.codePointAt(i));
  return result;
}

function checkSum(cmdArr, payload) {
  const sum = (arr) => arr.reduce((a, b) => a + b, 0);
  const total = sum(cmdArr) + sum(payload);
  const val = total % 100;
  return val < 10 ? '0' + val : '' + val;
}

function buildMessage(command, payload) {
  const cmdArr = getAsciiArrayFromStr(command);

  let data = payload || [];
  if (typeof payload === 'number') data = [payload];
  if (typeof payload === 'string') data = getAsciiArrayFromStr(payload);

  const checkSumVals = getAsciiArrayFromStr(checkSum(cmdArr, data));

  const message = [SOH, ...cmdArr];
  if (data.length > 0) message.push(...data);
  message.push(...checkSumVals, ETB);
  return message;
}

function bin2esc(arr) {
  const res = [];
  arr.forEach((v) => {
    switch (v) {
      case 0x12: res.push(0x22, 0x12); break;
      case 0x22: res.push(0x22, 0x22); break;
      case 0x01: res.push(0x22, 0x11); break;
      case 0x17: res.push(0x22, 0x27); break;
      case 0x06: res.push(0x22, 0x16); break;
      case 0x15: res.push(0x22, 0x25); break;
      default: res.push(v);
    }
  });
  return Uint8Array.from(res);
}

function esc2bin(arr) {
  const res = [];
  let escaped = false;
  arr.forEach((v) => {
    if (escaped) {
      escaped = false;
      switch (v) {
        case 0x11: res.push(0x01); return;
        case 0x27: res.push(0x17); return;
        case 0x16: res.push(0x06); return;
        case 0x25: res.push(0x15); return;
        case 0x12: res.push(0x12); return;
        case 0x22: res.push(0x22); return;
        default: res.push(v);
      }
      return;
    }
    if (v === 0x22) escaped = true;
    else res.push(v);
  });
  return Uint8Array.from(res);
}

// Virtual gearbox for bikes that don't report/accept gears (no X70/M71). It emulates a 1x12 gravel bike
// (config.virtualGearbox: chainring / cogs), not the 28 real gears of the Daum, so shifting is limited to
// 1..cogs.length. Speed [km/h] = rpm * ratio * wheel circumference [cm] * speedConversion, as in daumUSB.js.
const DEFAULT_VIRTUAL_GEARBOX = {
  chainring: 40,
  cogs: [51, 45, 39, 33, 28, 24, 21, 18, 16, 14, 12, 10], // Shimano 10-51
  defaultGear: 4,
};

function virtualGearbox() {
  return { ...DEFAULT_VIRTUAL_GEARBOX, ...(config.virtualGearbox || {}) };
}

function virtualGearCount() {
  return virtualGearbox().cogs.length;
}

// gear within 1..max; junk falls back to `fallback`
function clampGear(gear, max = config.daumRanges.max_gear, fallback = config.premium.defaultGear) {
  const g = Math.round(Number(gear));
  if (!Number.isFinite(g)) return fallback;
  return Math.min(max, Math.max(config.daumRanges.min_gear, g));
}

function clampVirtualGear(gear) {
  return clampGear(gear, virtualGearCount(), virtualGearbox().defaultGear);
}

function virtualRatio(gear) {
  const { chainring, cogs } = virtualGearbox();
  return chainring / cogs[clampVirtualGear(gear) - 1];
}

function virtualSpeed(rpm, gear) {
  if (!(rpm > 0)) return 0;
  return rpm * virtualRatio(gear) * config.gears.circumference * config.gears.speedConversion;
}

// X70 training data: time GS hr GS speed[m/s] GS slope% GS dist[m] GS rpm GS power GS physkJ GS realkJ GS torque GS gear+1 GS onOff GS rpmStatus
function parseTrainingData(payload) {
  const vals = payload.split(GS_CHAR);
  const gearVal = (v) => (v > 0 ? v - 1 : 0);

  const pedalRpm = Number.parseFloat(vals[5]);
  const data = {
    time: Number.parseInt(vals[0], 10),
    heartrate: Number.parseInt(vals[1], 10),
    speed: Number.parseFloat(vals[2]) * 3.6,
    slope: Number.parseFloat(vals[3]),
    distanceInternal: Number.parseInt(vals[4], 10),
    pedalRpm,
    power: Number.parseInt(vals[6], 10),
    gear: gearVal(Number.parseInt(vals[10], 10)),
  };

  data.isPedalling = pedalRpm > 0;
  if (!data.isPedalling) {
    // bike idles at ~25W with rpm==0 - force to 0 to avoid rolling in training apps
    data.power = 0;
    data.speed = 0;
  }

  return data;
}

// X00 "CosRec emulation": time GS pulse[1/s] GS speed[m/s] GS slope% GS dist[m] GS <SPACE>
// Older/basic telemetry command - some bikes answer this even though the richer X70 (>=1.380)
// is ACKed but never answered (firmware gate on the underlying control unit, independent of the
// cockpit display version reported by V70).
function parseControlData(payload) {
  const vals = payload.split(GS_CHAR);
  return {
    time: Number.parseInt(vals[0], 10),
    heartrate: Math.round(Number.parseFloat(vals[1]) * 60), // spec: pulse in 1/s -> bpm
    speed: Number.parseFloat(vals[2]) * 3.6, // m/s -> km/h, same convention as X70
    slope: Number.parseFloat(vals[3]),
    distanceInternal: Number.parseInt(vals[4], 10),
  };
}

// M70 PERSON_SET payload (136B): 4x28B zero limit struct (slope disabled via -100) + sex/age/height/weight/0/1
function getPersonData(user) {
  const buffer = Buffer.alloc(136);
  let offset = 0;

  for (let i = 0; i < 4; i++) {
    buffer.writeInt32LE(0, offset); offset += 4; // speed
    buffer.writeFloatLE(-100, offset); offset += 4; // slope (disabled)
    buffer.writeFloatLE(0, offset); offset += 4; // distance
    buffer.writeFloatLE(0, offset); offset += 4; // nm
    buffer.writeUInt16LE(0, offset); offset += 2; // height
    buffer.writeUInt16LE(0, offset); offset += 2; // kJoule
    buffer.writeUInt16LE(0, offset); offset += 2; // watt
    buffer.writeUInt16LE(0, offset); offset += 2; // forbiddenTime
    buffer.writeUInt8(0, offset); offset += 1; // pulse
    buffer.writeUInt8(0, offset); offset += 1; // time
    buffer.writeUInt8(0, offset); offset += 1; // rpm
    buffer.writeUInt8(0, offset); offset += 1; // unused1
  }

  const sex = user && user.sex === 'F' ? 2 : 1;
  buffer.writeInt32LE(sex, offset); offset += 4;
  buffer.writeInt32LE(user && user.age !== undefined ? user.age : 1, offset); offset += 4;
  buffer.writeInt32LE(user && user.length !== undefined ? user.length : 175, offset); offset += 4;
  buffer.writeFloatLE(user && user.weight !== undefined ? user.weight : 70, offset); offset += 4;
  buffer.writeFloatLE(0, offset); offset += 4; // realisticKJFactor
  buffer.writeUInt32LE(1, offset); offset += 4; // cockpitPerson

  return buffer;
}

function normalizePort(portVal) {
  return Number(portVal);
}

/* ---------------------------- Daum Premium comms ---------------------------- */

class DaumPremium {
  constructor() {
    this.port = null;
    this.emitter = new EventEmitter();
    this.recvState = this.initRecvState();
    this.sendChain = Promise.resolve();
    this.pollTimer = null;
    this.connected = false;
    this.writePromise = null;
    this.loadControlEnabled = false;
    this.openRetryTimer = null;
    this.stopped = false;
    this.polling = false;
    this.x70Supported = undefined; // unknown until the first poll; set to false after the first ResponseTimeout
    this.m71Supported = undefined; // same for gear set/get (M71)
    this.lastRpm = undefined; // last measured cadence, to recompute the SIM power right after shifting
    this.connectionId = 0; // bumped on every connect/disconnect so in-flight requests of an old link abort
    this.wasStarted = false; // start() ran at least once -> re-run it automatically after a reconnect
    this.startRetryTimer = null;
    this.ackFailures = 0;
  }

  initRecvState() {
    return { waitingForACK: false, waitingForStart: false, waitingForEnd: false, partialCmd: '', queue: [] };
  }

  setState(ack, start, end) {
    this.recvState.waitingForACK = ack;
    this.recvState.waitingForStart = start;
    this.recvState.waitingForEnd = end;
  }

  /**
   * Opens the transport (serial or TCP/IP, per config.bike.transport) and starts the connection.
   */
  open() {
    this.stopped = false;
    if (config.bike.transport === 'tcpip') {
      this.openTcp();
    } else {
      this.openSerial();
    }
    return this.emitter;
  }

  openSerial() {
    const path = config.daumCockpit.serialPath;
    logger.info('openSerial - opening ' + path);

    this.port = new SerialPort({
      path,
      autoOpen: false,
      baudRate: config.premium.port.baudrate,
      dataBits: config.premium.port.dataBits,
      parity: config.premium.port.parity,
      stopBits: config.premium.port.stopBits,
    });

    this.attachPortHandlers();
    this.internalOpenSerial();
  }

  internalOpenSerial() {
    const port = this.port;
    port.open((err) => {
      if (!err || port !== this.port) return;
      // opening failed - 'close' won't fire for a port that never opened, so schedule the retry here
      logger.debug('premium port is not open, retrying');
      this.scheduleReconnect();
    });
  }

  openTcp() {
    const host = config.bike.host;
    const port = normalizePort(config.bike.port) || 51955;
    logger.info(`openTcp - connecting to ${host}:${port}`);

    const socket = new net.Socket();
    this.port = socket;
    this.attachPortHandlers();
    // give up on connect attempts that hang (e.g. unplugged cable) so the reconnect logic can retry;
    // a dead established link is detected via keepalive + failed polls (see pollTrainingData)
    socket.setTimeout(CONNECT_TIMEOUT_MS, () => socket.destroy(new Error('connect timeout')));
    socket.setKeepAlive(true, 5000);
    socket.connect(port, host, () => {
      socket.setTimeout(0);
      this.onPortOpen();
    });
  }

  attachPortHandlers() {
    const port = this.port; // handlers of a stale (replaced) socket must not touch current state

    port.on('data', (data) => {
      if (port !== this.port) return;
      logger.debug('[IN]: ' + Buffer.from(data).toString('hex'));
      this.emitter.emit('raw', data);
      this.onData(data);
    });

    port.on('close', () => {
      if (port !== this.port) return;
      logger.debug('premium port closed');
      this.handleDisconnect();
    });

    port.on('error', (err) => {
      if (port !== this.port) return;
      logger.debug('premium port error: ' + err.message);
      if (this.emitter.listenerCount('error') > 0) {
        this.emitter.emit('error', '[daumPremium.js] - ' + err.message);
      }
      // a 'close' follows for sockets, which triggers the reconnect
    });

    if (config.bike.transport !== 'tcpip') {
      port.on('open', () => this.onPortOpen());
    }
  }

  onPortOpen() {
    logger.debug('premium port open');
    this.connected = true;
    this.connectionId++;
    this.ackFailures = 0;
    this.setState(false, true, false);
    // must be read before emitting: the facade's 'connected' listener calls start(), which sets wasStarted
    const isReconnect = this.wasStarted;
    this.emitter.emit('key', '[daumPremium.js] - port open');
    this.emitter.emit('connected');

    // reconnect after a drop: the facade only calls start() once, so redo the startup ourselves
    if (isReconnect && !this.stopped) setImmediate(() => this.start());
  }

  handleDisconnect() {
    const wasConnected = this.connected;
    this.connected = false;
    this.connectionId++; // aborts in-flight requests of the dead link
    this.loadControlEnabled = false; // a power-cycled bike has load control off again

    if (this.pollTimer) {
      clearInterval(this.pollTimer);
      this.pollTimer = null;
    }

    if (this.stopped) return;

    if (wasConnected) {
      logger.warn(`connection to the bike lost - reconnecting every ${RECONNECT_INTERVAL_MS / 1000}s`);
      this.emitter.emit('key', '[daumPremium.js] - connection lost, reconnecting');
    }
    this.scheduleReconnect();
  }

  scheduleReconnect() {
    if (this.stopped || this.openRetryTimer) return;
    this.openRetryTimer = setTimeout(() => {
      this.openRetryTimer = null;
      if (this.stopped) return;
      this.recvState = this.initRecvState();
      if (config.bike.transport === 'tcpip') {
        this.openTcp();
      } else {
        this.openSerial();
      }
    }, RECONNECT_INTERVAL_MS);
  }

  // drop a link that stopped answering at all (no ACK) so handleDisconnect() re-establishes it
  forceReconnect() {
    if (!this.port) return;
    if (config.bike.transport === 'tcpip') {
      this.port.destroy();
    } else if (this.port.isOpen) {
      this.port.close();
    } else {
      this.handleDisconnect();
    }
  }

  /**
   * Runs the Daum Premium startup sequence (Y00 -> V00 -> [setPerson] -> setGear -> poll X70)
   */
  async start() {
    const isRestart = this.wasStarted; // reconnect / retry: keep the gear the rider picked meanwhile
    this.wasStarted = true;
    if (this.startRetryTimer) {
      clearTimeout(this.startRetryTimer);
      this.startRetryTimer = null;
    }
    const connId = this.connectionId;
    // M70/M71 are answered by the same firmware generation as X70: once we know it ignores X70 (e.g. on a
    // reconnect), don't burn 2x10s on them again
    const skipOptional = this.x70Supported === false;

    try {
      const deviceType = await this.getDeviceType();
      const version = await this.getProtocolVersion();
      logger.info(`start - deviceType: ${deviceType}, version: ${version}`);
      this.emitter.emit('key', `[daumPremium.js] - deviceType: ${deviceType}, version: ${version}`);

      if (config.user && !skipOptional) {
        try {
          await this.setPerson(config.user);
          this.emitter.emit('key', '[daumPremium.js] - setPerson done');
        } catch (err) {
          logger.warn('setPerson failed: ' + err.message);
        }
      }

      if (!skipOptional) {
        try {
          await this.setGear(isRestart ? global.globalgear_daum : config.premium.defaultGear);
          this.emitter.emit('key', '[daumPremium.js] - setGear to default gear');
        } catch (err) {
          // some bikes/firmwares don't implement M71 - don't let that block ERG (S23) from working
          logger.warn('setGear failed: ' + err.message);
        }
        // the 'default gear' above is meant for the real gearbox; the virtual one has its own start gear
        if (this.useVirtualGear() && !isRestart) this.resetVirtualGear();
      }

      if (connId !== this.connectionId) return; // link dropped meanwhile; the reconnect re-runs start()
      logger.info('start up complete');
      this.startPolling();
    } catch (err) {
      logger.error('start failed: ' + err.message);
      if (this.emitter.listenerCount('error') > 0) {
        this.emitter.emit('error', '[daumPremium.js] - start failed: ' + err.message);
      }

      // no ACK at all: the link is dead, rebuild it (the reconnect re-runs start() on its own)
      if (err.message.startsWith('ACKTimeout') && connId === this.connectionId) {
        this.forceReconnect();
        return;
      }

      // link still up but the bike didn't answer properly (e.g. still booting): try again
      if (!this.stopped && this.connected && connId === this.connectionId && !this.startRetryTimer) {
        this.startRetryTimer = setTimeout(() => {
          this.startRetryTimer = null;
          if (!this.stopped && this.connected) this.start();
        }, RECONNECT_INTERVAL_MS);
      }
    }
  }

  startPolling() {
    if (this.pollTimer) clearInterval(this.pollTimer);
    this.polling = false;
    this.pollTimer = setInterval(() => this.pollTrainingData(), config.premium.pollInterval);
  }

  async pollTrainingData() {
    // guard against overlapping polls piling up if a single X70 request is slow to respond / times out
    if (this.polling || !this.connected) return;
    this.polling = true;

    try {
      let data;
      if (this.x70Supported === false) {
        data = await this.getTrainingDataFallback();
      } else {
        try {
          data = await this.getTrainingData();
          this.x70Supported = true;
        } catch (err) {
          // only "ACKed but never answered" means the bike lacks X70; anything else (dead link, ...) is a
          // connection problem and must not permanently switch us to the fallback
          if (err.message !== 'ResponseTimeout') throw err;
          logger.warn('X70 not answered - falling back to X00+S21+S23 for this and future polls: ' + err.message);
          this.x70Supported = false;
          // gear was still a real one (M71 worked) -> start the virtual gearbox at its own start gear
          if (this.m71Supported !== false) this.resetVirtualGear();
          data = await this.getTrainingDataFallback();
        }
      }

      this.ackFailures = 0;
      // keep the globals server.js (shiftGear, SIM via BLE) relies on up to date, like daumUSB.js does
      global.globalspeed_daum = data.speed;
      global.globalpower_daum = data.power;
      if (Number.isFinite(data.gear)) global.globalgear_daum = data.gear;
      this.emitter.emit('data', {
        speed: Number(data.speed.toFixed(1)),
        rpm: Math.round(data.pedalRpm),
        gear: data.gear,
        power: data.power,
      });

      this.lastRpm = data.pedalRpm;

      // run power simulation in SIM mode, same as daumUSB.js
      if (global.globalmode === 'SIM') {
        // the gear may have been shifted while this poll was running: use the current virtual gear, or the
        // stale power computed from the old gear would overwrite the one sent right after the shift
        const simSpeed = this.useVirtualGear() ? virtualSpeed(data.pedalRpm, global.globalgear_daum) : data.speed;
        const simpower = daumSIM.physics(
          global.globalwindspeed_ble,
          global.globalgrade_ble,
          global.globalcrr_ble,
          global.globalcw_ble,
          simSpeed
        );
        this.setPower(simpower.toFixed(0)).catch((err) => logger.warn('SIM setPower failed: ' + err.message));
      }
    } catch (err) {
      if (err.message !== 'connection lost') {
        logger.warn('pollTrainingData failed: ' + err.message);
        if (this.emitter.listenerCount('error') > 0) {
          this.emitter.emit('error', '[daumPremium.js] - ' + err.message);
        }
      }

      // no ACK at all = the link is dead (bike powered off / cable pulled without the socket noticing);
      // a mere ResponseTimeout just means the bike ignores that command, which is not a link problem
      if (err.message.startsWith('ACKTimeout') && ++this.ackFailures >= MAX_ACK_FAILURES) {
        logger.warn('bike stopped acknowledging requests - re-establishing the connection');
        this.ackFailures = 0;
        this.forceReconnect();
      }
    } finally {
      this.polling = false;
    }
  }

  stop() {
    this.stopped = true;
    this.wasStarted = false;
    this.connectionId++;

    if (this.pollTimer) {
      clearInterval(this.pollTimer);
      this.pollTimer = null;
    }

    if (this.startRetryTimer) {
      clearTimeout(this.startRetryTimer);
      this.startRetryTimer = null;
    }

    if (this.openRetryTimer) {
      clearTimeout(this.openRetryTimer);
      this.openRetryTimer = null;
    }

    this.connected = false;

    if (this.port) {
      if (config.bike.transport === 'tcpip') {
        this.port.destroy();
      } else if (this.port.isOpen) {
        this.port.close();
      }
    }
  }

  restart() {
    logger.debug('Daum Premium restart');
    this.stop();
    this.emitter.once('connected', () => this.start());
    setTimeout(() => this.open(), config.timeouts.open);
  }

  /* ---------------------------- byte-stream parser (ported from incyclist premium/comms.ts onData) ---------------------------- */

  onData(data, depth = 0) {
    let cmd = '';
    const MAX_DEPTH = 5;

    if (this.recvState.waitingForEnd && this.recvState.partialCmd) {
      cmd = this.recvState.partialCmd;
    }

    const incoming = Buffer.isBuffer(data) ? data : Buffer.from(data, 'latin1');

    for (let i = 0; i < incoming.length; i++) {
      const getRemaining = () => {
        let remaining = '';
        const done = i === incoming.length - 1;
        if (!done) {
          for (let j = i + 1; j < incoming.length; j++) remaining += String.fromCharCode(incoming.readUInt8(j));
        }
        return remaining;
      };

      const c = incoming.readUInt8(i);

      if (c === ACK && this.recvState.waitingForACK) {
        this.recvState.waitingForStart = true;
        this.recvState.waitingForACK = false;
        const remaining = getRemaining();
        this.recvState.queue.push({ type: 'ACK' });
        if (remaining && depth < MAX_DEPTH) return this.onData(remaining, depth + 1);
        return;
      } else if (c === NAK && this.recvState.waitingForACK) {
        this.recvState.waitingForStart = true;
        this.recvState.waitingForACK = false;
        const remaining = getRemaining();
        this.recvState.queue.push({ type: 'NAK' });
        if (remaining && depth < MAX_DEPTH) return this.onData(remaining, depth + 1);
        return;
      } else if (c === SOH && this.recvState.waitingForStart) {
        this.recvState.waitingForStart = false;
        this.recvState.waitingForEnd = true;
      } else if (c === ETB && this.recvState.waitingForEnd) {
        const remaining = getRemaining();
        this.recvState.waitingForEnd = false;

        if (cmd.length < 5) {
          this.recvState.queue.push({ type: 'Error', error: new Error('illegal data'), data: cmd });
        } else {
          const cmdStr = cmd.substring(0, cmd.length - 2);
          const checksumExtracted = cmd.slice(-2);
          const checksumCalculated = checkSum(getAsciiArrayFromStr(cmdStr), []);

          if (checksumExtracted === checksumCalculated) {
            const payload = cmd.substring(3, cmd.length - 2);
            this.recvState.queue.push({ type: 'Response', cmd: cmd.substring(0, 3), data: payload });
          } else {
            this.recvState.queue.push({ type: 'Error', error: new Error('checksum error'), data: cmd });
            this.recvState.waitingForACK = false;
            this.recvState.waitingForStart = true;
            this.recvState.waitingForEnd = false;
          }
        }
        cmd = '';
        if (remaining && depth < MAX_DEPTH) return this.onData(remaining, depth + 1);
        return;
      } else if (this.recvState.waitingForEnd && c !== SOH && c !== ACK && c !== NAK) {
        cmd += String.fromCharCode(c);
      }
    }

    this.recvState.partialCmd = this.recvState.waitingForEnd ? cmd : '';
  }

  /* ---------------------------- transport write / ACK / response waiting ---------------------------- */

  portWrite(buffer) {
    return new Promise((resolve, reject) => {
      logger.debug('[OUT]: ' + buffer.toString('hex'));
      this.port.write(buffer, (err) => (err ? reject(err) : resolve()));
    });
  }

  async waitForACK(timeout, connId) {
    const start = Date.now();
    while (Date.now() - start < timeout) {
      if (connId !== this.connectionId) throw new Error('connection lost');
      const response = this.recvState.queue.shift();
      if (!response) {
        await sleep(5);
        continue;
      }
      if (response.type === 'ACK' || response.type === 'NAK') {
        return response.type === 'ACK';
      }
    }
    throw new Error('ACKTimeout');
  }

  async waitForResponse(timeout, connId) {
    const start = Date.now();
    while (Date.now() - start < timeout) {
      if (connId !== this.connectionId) throw new Error('connection lost');
      const response = this.recvState.queue.shift();
      if (!response) {
        await sleep(5);
        continue;
      }
      return response;
    }
    throw new Error('ResponseTimeout');
  }

  async sendAck() {
    await this.portWrite(Buffer.from([ACK]));
  }

  async sendNak() {
    await this.portWrite(Buffer.from([NAK]));
  }

  /**
   * Sends a command and returns the response payload (string). Serializes commands so only
   * one is in flight at a time, matching the request/ACK/response/ACK flow of the bike.
   */
  send(command, payload = '', opts = {}) {
    const run = () => this.doSend(command, payload, opts);
    const result = this.sendChain.then(run, run);
    this.sendChain = result.then(() => {}, () => {});
    return result;
  }

  async doSend(command, payload, opts) {
    const message = buildMessage(command, payload);
    const logString = opts.logString || command;
    const isTcp = config.bike.transport === 'tcpip';
    // the 11s ACK timeout of the spec targets RS232; over TCP the bike answers within ~100ms
    const ackTimeout = opts.ackTimeout || (isTcp ? TCP_ACK_TIMEOUT_MS : config.premium.ackTimeout);
    const ackRetries = opts.ackRetries !== undefined ? opts.ackRetries : config.premium.ackRetries;
    const responseTimeout = opts.responseTimeout || config.premium.responseTimeout;

    if (!this.port || !this.connected) throw new Error('not connected');
    const connId = this.connectionId;

    let ok = false;
    let retryCnt = 0;

    while (!ok && retryCnt < ackRetries) {
      if (connId !== this.connectionId) throw new Error('connection lost');
      if (retryCnt > 0) logger.debug(`resending ${logString}`);
      this.setState(true, false, false);
      await this.portWrite(Buffer.from(message));

      try {
        ok = await this.waitForACK(ackTimeout, connId);
      } catch (err) {
        if (err.message === 'connection lost') throw err;
        // TCP delivers reliably: a missing ACK means the link is dead, not a corrupted frame, so resending
        // N times only delays the reconnect (a NAK, i.e. a checksum complaint, is still retried below)
        if (isTcp) throw new Error(`ACKTimeout: ${logString}`);
        ok = false;
      }

      if (!ok) {
        await sleep(config.premium.nakRetryDelay);
        retryCnt++;
      }
    }

    if (!ok) throw new Error(`ACKTimeout: ${logString}`);

    let retry = 0;
    while (retry <= config.premium.checksumRetries) {
      const response = await this.waitForResponse(responseTimeout, connId);

      if (response.type === 'Response') {
        await this.sendAck();
        return response.data;
      }

      if (response.type === 'Error') {
        await this.sendNak();
        retry++;
        continue;
      }
    }

    throw new Error(`response error: ${logString}`);
  }

  /*
  ====================================== Commands (SP-KOMM-PM1 §3) ==============================================
  */

  async getProtocolVersion() {
    const data = await this.send('V00', '', { logString: 'getProtocolVersion', ackTimeout: config.premium.detectTimeout, ackRetries: config.premium.detectRetries });
    return data.substring(0, 1) + '.' + data.substring(1);
  }

  async getDashboardVersion() {
    return this.send('V70', '', { logString: 'getDashboardVersion' });
  }

  async getDeviceType() {
    const str = await this.send('Y00', '', { logString: 'getDeviceType' });
    if (str === '0') return 'run';
    if (str === '2') return 'bike';
    if (str === '7') return 'lyps';
    throw new Error('unknown device type ' + str);
  }

  async setLoadControl(enabled) {
    const data = await this.send('S20', enabled ? '1' : '0', { logString: 'setLoadControl' });
    return data === '1';
  }

  async getLoadControl() {
    const data = await this.send('S20', '', { logString: 'getLoadControl' });
    return data === '1';
  }

  async setPower(power) {
    // load control must be enabled once before the bike will honour setPower/S23 (ERG mode)
    if (!this.loadControlEnabled) {
      try {
        await this.setLoadControl(true);
        this.loadControlEnabled = true;
      } catch (err) {
        logger.warn('setLoadControl failed: ' + err.message);
      }
    }

    const powerStr = Number(power).toFixed(2);
    const str = await this.send('S23', powerStr, { logString: 'setPower' });
    return Number.parseInt(str, 10);
  }

  async getPower() {
    const str = await this.send('S23', '', { logString: 'getPower' });
    return Number.parseInt(str, 10);
  }

  // true when the bike can't tell/accept gears (X70/M71 unanswered): ergoFACE then keeps the gear itself
  useVirtualGear() {
    return this.x70Supported === false || this.m71Supported === false;
  }

  // gears that can be selected: the real 1..28, or the virtual 1..cogs.length
  gearRange() {
    return {
      min: config.daumRanges.min_gear,
      max: this.useVirtualGear() ? virtualGearCount() : config.daumRanges.max_gear,
    };
  }

  // back to the virtual start gear (only when it's ergoFACE's own gear, never a gear the user picked)
  resetVirtualGear() {
    global.globalgear_daum = virtualGearbox().defaultGear;
  }

  async setGear(gear) {
    if (!this.useVirtualGear()) {
      const gearVal = clampGear(gear);
      try {
        const str = await this.send('M71', String(gearVal), { logString: 'setGear' });
        this.m71Supported = true;
        const real = Number.parseInt(str, 10);
        if (Number.isFinite(real)) global.globalgear_daum = real;
        return real;
      } catch (err) {
        if (err.message !== 'ResponseTimeout') throw err;
        logger.warn('M71 not answered - using a virtual gear from now on: ' + err.message);
        this.m71Supported = false;
      }
    }

    const virtualGear = clampVirtualGear(gear);
    global.globalgear_daum = virtualGear;
    this.applyGearToSimPower(virtualGear);
    return virtualGear;
  }

  // SIM mode: the new gear changes the speed, so the power changes too - send it right away (S23 goes to the
  // serial queue as the next command, behind only the one currently running) instead of with the next poll,
  // so shifting feels immediate. The jump is intended, no ramp.
  applyGearToSimPower(gear) {
    if (global.globalmode !== 'SIM' || !this.connected || this.lastRpm === undefined) return;

    const speed = virtualSpeed(this.lastRpm, gear);
    global.globalspeed_daum = speed;
    const simpower = daumSIM.physics(
      global.globalwindspeed_ble,
      global.globalgrade_ble,
      global.globalcrr_ble,
      global.globalcw_ble,
      speed
    );
    const watts = simpower.toFixed(0);
    this.emitter.emit('key', `[daumPremium.js] - gear ${gear}: SIM power ${watts} W (${speed.toFixed(1)} km/h at ${Math.round(this.lastRpm)} rpm)`);
    this.setPower(watts).catch((err) => logger.warn('SIM setPower after shifting failed: ' + err.message));
  }

  async getGear() {
    const str = await this.send('M71', '', { logString: 'getGear' });
    return Number.parseInt(str, 10);
  }

  async getActualBikeType() {
    const str = await this.send('M72', '', { logString: 'getActualBikeType' });
    if (str === '0') return 'allround';
    if (str === '1') return 'race';
    if (str === '2') return 'mountain';
    throw new Error('unknown actual bike type ' + str);
  }

  async setActualBikeType(bikeType) {
    const val = bikeType === 'mountain' ? '2' : bikeType === 'allround' ? '0' : '1'; // race/triathlon -> 1
    const str = await this.send('M72', val, { logString: 'setActualBikeType' });
    if (str === '0') return 'allround';
    if (str === '1') return 'race';
    if (str === '2') return 'mountain';
    throw new Error('unknown actual bike type ' + str);
  }

  async getTrainingData() {
    const data = await this.send('X70', '', { logString: 'getTrainingData' });
    return parseTrainingData(data);
  }

  async getControlData() {
    const data = await this.send('X00', '', { logString: 'getControlData' });
    return parseControlData(data);
  }

  async getCadence() {
    const str = await this.send('S21', '', { logString: 'getCadence' });
    return Number.parseFloat(str);
  }

  /**
   * Some bikes ACK X70 but never answer it (control-unit firmware below the ">=1.380" gate,
   * even though the cockpit display version reported by V70 is higher) - compose the same shape
   * from the older X00 (speed/slope/distance/time) + S21 (cadence) + S23 (power) instead.
   */
  async getTrainingDataFallback() {
    const control = await this.getControlData();
    const pedalRpm = await this.getCadence();
    const power = await this.getPower();
    const isPedalling = pedalRpm > 0;
    // no gear from the bike: use the virtual one, and derive the speed from cadence and gear (as Classic does)
    // instead of X00's speed, which doesn't reflect the gear ergoFACE shows
    const gear = clampVirtualGear(global.globalgear_daum);

    return {
      ...control,
      pedalRpm,
      power: isPedalling ? power : 0,
      speed: isPedalling ? virtualSpeed(pedalRpm, gear) : 0,
      bikeSpeed: control.speed,
      gear,
      isPedalling,
    };
  }

  async setSafetyTimeout(tenthsOfSecond) {
    return this.send('F00', String(tenthsOfSecond), { logString: 'setSafetyTimeout' });
  }

  async sendReservedCommand(cmdId, dataBuffer) {
    let buffer;
    if (dataBuffer && dataBuffer.length > 0) {
      buffer = Buffer.alloc(dataBuffer.length + 4);
      buffer.writeInt16LE(cmdId, 0);
      buffer.writeUInt16LE(dataBuffer.length, 2);
      dataBuffer.copy(buffer, 4);
    } else {
      buffer = Buffer.alloc(4);
      buffer.writeInt16LE(cmdId, 0);
      buffer.writeUInt16LE(0, 2);
    }

    const escaped = bin2esc(Uint8Array.from(buffer));
    const resStr = await this.send('M70', escaped, { logString: `M70(${cmdId})`, isBinary: true });
    const resBytes = Uint8Array.from(Array.from(resStr).map((ch) => ch.codePointAt(0)));
    return Buffer.from(esc2bin(resBytes));
  }

  async setPerson(user) {
    const res = await this.sendReservedCommand(ReservedCommands.PERSON_SET, getPersonData(user));
    const success = res.readInt16LE(0) === ReservedCommands.PERSON_SET;
    if (!success) throw new Error('setPerson: illegal response');
    return true;
  }

  /* ---------------------------- daumUSB.js-compatible extras used by the server ---------------------------- */

  setProgram() {
    // Premium bikes don't have a Classic-style program slot; ERG/SIM is driven purely via S23/M71.
    logger.debug('setProgram - not applicable for Daum Premium, ignored');
  }

  async setWattProfile(profile) {
    // 0 = increment, 1 = decrement (matches Classic 0x68 semantics used by the GPIO shift buttons)
    try {
      const current = await this.getPower();
      const next = profile === 0 ? current + 5 : current - 5;
      await this.setPower(Math.max(25, Math.min(800, next)));
    } catch (err) {
      logger.warn('setWattProfile failed: ' + err.message);
    }
  }
}

module.exports = DaumPremium;
module.exports.utils = { clampGear, clampVirtualGear, virtualGearCount, virtualRatio, virtualSpeed, buildMessage, checkSum, bin2esc, esc2bin, parseTrainingData, parseControlData, getPersonData, normalizePort };
