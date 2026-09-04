const EventEmitter = require('events');

class DaumBLE extends EventEmitter {
  constructor (serverCallback, name) {
    super();
    this.name = name;
  }
  notifyFTMS (event) {
  }
  setName (name) {
    this.name = name;
  }
}

module.exports = DaumBLE;
