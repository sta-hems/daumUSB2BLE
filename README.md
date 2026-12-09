# ergoFACE

Turns a Daum ergobike into a Bluetooth LE smart trainer, so apps like Zwift can control and read
from it directly — no separate turbo trainer needed. Runs on a Raspberry Pi (or any Linux box with
Bluetooth LE) sitting between your bike and your training app.

* Originally built for the Daum 8008 TRS (**Classic** protocol, USB/RS232)
* Also supports Daum **Premium/Medical** bikes (e.g. ergo_bike Premium 8i) over USB or TCP/IP
* Broadcasts ride metrics over **ANT+** in addition to BLE
* Forked from [uhulahen/daumUSB2BLE](https://github.com/uhulahen/daumUSB2BLE), updated to work with
  current Zwift on modern Linux

## Contents

* [Supported bikes](#supported-bikes)
* [Prerequisites](#prerequisites)
* [Installation](#installation)
* [Configuration](#configuration)
  * [Bike protocol](#bike-protocol)
  * [Premium bike on a direct LAN cable](#premium-bike-on-a-direct-lan-cable)
  * [SIM mode / physics](#sim-mode--physics)
  * [GPIO gear shifters](#gpio-gear-shifters)
* [Running it](#running-it)
  * [Manually](#manually)
  * [As a service (autostart on boot)](#as-a-service-autostart-on-boot)
* [Web dashboard](#web-dashboard)
* [Features](#features)
* [Known limitations](#known-limitations)
* [Roadmap](#roadmap)

## Supported bikes

| Protocol | Models | Connection |
|---|---|---|
| **Classic** | 8008 TRS, TRS Pro, TRS3, 8080, Cardio, Fitness, Vita De Luxe, Therapie, ergo_lyps Cardio Pro | USB/RS232 |
| **Premium/Medical** | e.g. ergo_bike Premium 8i (device software ≥ 1.316) | USB/RS232 or TCP/IP |

By default `bike.protocol: 'auto'` in `config.yml` detects which one is connected — no manual
switch needed. See [Bike protocol](#bike-protocol) for details.

## Prerequisites

* **For Classic bikes:** an RS232-to-USB converter, plus a Daum "programming cable" (or a
  custom-built one, see [this guide](https://bikeboard.at/forum/topic/1564-schnittstellenkabel-rs-232-an-pc/#comment-2424750))
* **For Premium bikes over TCP/IP** (e.g. 8i): just the bike's IP address on your local network —
  no cable needed
* A Bluetooth 4 LE capable adapter (built in on Raspberry Pi 3 and later — no extra adapter needed)
* A Raspberry Pi 3 or newer, if you want to shift gears via GPIO buttons
* A Garmin ANT+ USB stick, if you want to broadcast workout metrics via ANT+ (e.g. to a smartwatch)
* [Node.js](https://nodejs.org/en/) — version 20 is used for development; 16+ likely also works

## Installation

1. Install the dependencies:
   ```shell
   npm ci
   ```
2. Follow the [bleno Linux setup steps](https://github.com/abandonware/bleno#linux) so the
   Bluetooth adapter can be used without running everything as root.
3. Make sure your user can access the USB serial adapter (on Arch Linux this requires the `uucp`
   group).
4. Pin the serial adapter to a stable device path with a udev rule (adjust the vendor/product id
   for your adapter):
   ```
   SUBSYSTEM=="tty", ATTRS{idVendor}=="067b", ATTRS{idProduct}=="23a3", SYMLINK+="ttyDaumUsbSerial", MODE="0660", GROUP="uucp"
   ```
5. If you want to broadcast ride metrics via ANT+, add a udev rule for the ANT+ stick too (adjust
   the vendor/product id for your stick):
   ```
   SUBSYSTEM=="usb", ATTR{idVendor}=="0fcf", ATTR{idProduct}=="1009", MODE="0660", GROUP="uucp"
   ```

## Configuration

All configuration lives in [`config.yml`](config.yml).

### Bike protocol

```yaml
bike:
    protocol: 'auto'    # classic | premium | auto
    transport: 'serial' # serial | tcpip (Premium only - Classic is serial-only)
    host: ''             # Premium over TCP/IP: the bike's IP address, e.g. '192.168.2.211'
    port: 51955
    name: ''             # optional: overrides the advertised BLE device name (auto-picked otherwise)

user:
    sex: 'M'    # M | F
    age: 35
    length: 180 # cm
    weight: 80  # kg

bikeType: 'race' # race | mountain | allround
```

`protocol: 'auto'` tries the Premium handshake first and falls back to Classic if the bike doesn't
answer. Set it explicitly to `classic` or `premium` to skip detection.

Some Premium units ACK the `X70`/`M71`/`M72` commands but never answer them, even though the
cockpit display reports a firmware version above the documented `≥1.380`/`≥2.000` thresholds — this
happens when the underlying control unit's protocol engine is on an older version than the display
firmware. ergoFACE detects this automatically (one failed `X70` request) and falls back to
composing the same telemetry from `X00` (speed/slope/distance/time) + `S21` (cadence) + `S23`
(power) instead. The bike can't read or set gears in that case, so ergoFACE keeps a **virtual gear**
itself. It emulates a 1x12 gravel bike (`virtualGearbox` in `config.yml`: 40-tooth chainring, 10–51
cassette, start in gear 4) with **12 gears**; the cockpit/dashboard/GPIO shifters change it, it is
reported as `gear` right away, and speed is calculated from cadence × gear ratio × wheel circumference.
So in SIM mode a higher gear at the same cadence means more speed and therefore more watts, and
the new power is sent to the bike right after shifting (not with the next poll). Change
`chainring` / `cogs` to match your own bike. Classic bikes keep their real 28 gears. No further
configuration needed.

### Premium bike on a direct LAN cable

You don't need the bike in your home network: plug it straight into the Pi's Ethernet port and keep
the Pi's Wi-Fi for internet and SSH. The Pi then acts as the bike's DHCP server on `eth0` (this uses
NetworkManager, the default on current Raspberry Pi OS; `bike-lan` is just a name):

```shell
sudo nmcli con add type ethernet ifname eth0 con-name bike-lan ipv4.method shared ipv4.addresses 10.42.0.1/24 ipv6.method disabled connection.autoconnect-priority 100
sudo nmcli con mod netplan-eth0 connection.autoconnect no   # only if a default DHCP-client profile for eth0 exists
sudo nmcli con up bike-lan
```

Power on the bike and look up the address it was given:

```shell
sudo cat /var/lib/NetworkManager/dnsmasq-eth0.leases
```

Pin that address to the bike's MAC (second column of the lease), so it survives reboots, and put it
into `config.yml` as `bike.host`:

```shell
echo "dhcp-host=<bike-mac>,<bike-ip>" | sudo tee /etc/NetworkManager/dnsmasq-shared.d/bike.conf
sudo nmcli con down bike-lan; sudo nmcli con up bike-lan
```

If the connection to the bike drops (cable pulled, bike switched off), ergoFACE notices within a few
seconds and reconnects on its own — the interval is `premium.reconnectInterval` in `config.yml`.

### SIM mode / physics

If you want to use SIM mode, tune these to match yourself and your bike:

```yaml
simulation:
    maxGrade: 16   # steeper grades from the training app get clamped to this
    mRider: 83     # your weight in kg
    mBike: 9       # the bike's weight in kg

gearbox:           # gear ratios used for speed calculation - defaults match the Daum 8008 TRS
    g1: 1.75       # if your model differs, adjust these; a mismatch doesn't break anything,
    g2: 1.85       # it just makes the speed shown on the bike's own display incorrect
    ...            # (28 gears total - see config.yml for the full list)
```

The air resistance uses the wind resistance coefficient the training app sends (FTMS, in kg/m, i.e.
already ½·air density·CdA): drag force = coefficient × (speed + wind)².

### GPIO gear shifters

To shift gears with two external buttons wired to the Pi's GPIO pins:

```yaml
gpio:
    enabled: true
    geargpio: 1  # starting gear
    ratio: 1     # gears shifted per button press
    minGear: 1
    maxGear: 28  # must match your gearbox config
    debounceTimeout: 10
    shiftUpPin: 4
    shiftDownPin: 17
```

## Running it

### Manually

```shell
sudo node server.js
```

### As a service (autostart on boot)

This lets you just plug the Raspberry Pi into power and ride — no manual start needed.

1. Copy the unit files (adjust `ExecStart`/`WorkingDirectory` in `ergoFACE.service` to wherever you
   cloned this repo, e.g. `/home/pi/daumUSB2BLE`):
   ```shell
   sudo cp lib/systemd/system/ergoFACE.service lib/systemd/system/legacy-bluetooth.service /etc/systemd/system/
   sudo chmod 644 /etc/systemd/system/ergoFACE.service /etc/systemd/system/legacy-bluetooth.service
   ```
2. Enable and start both services:
   ```shell
   sudo systemctl daemon-reload
   sudo systemctl enable --now ergoFACE.service legacy-bluetooth.service
   ```
3. Check it's running:
   ```shell
   sudo systemctl status ergoFACE.service
   ```

Once it's running: plug in the RS232-to-USB converter (or make sure the Premium bike is reachable
over the network) and power on the bike. ergoFACE connects, then your Daum bike shows up in Zwift
(or any other app that speaks BLE FTMS/CPS) as a controllable trainer.

## Web dashboard

Open `http://<pi-address>:3000` in a browser (a fixed IP for the Pi on your router makes this
easier to find again) to follow ergoFACE's activity live: current power, rpm, speed, gear and
program, plus the raw socket log. From there you can also:

* toggle between **ERG** and **SIM** mode, and between shifting gears or setting power
* select a gear or program directly
* stop / restart the bike connection
* watch the key / raw / error event log

## Features

**Common**
* Web dashboard with live data and logs, built on Bootstrap
* Exposes BLE GATT FTMS (Fitness Machine) and CPS (Cycling Power) services
* Supports Classic and Premium/Medical bikes, with automatic protocol detection
* Premium bikes reconnect automatically after a dropped cable or a power-cycled bike

**In Zwift**
* ERG mode (FTMS control point), switchable mid-workout from the Zwift app
* SIM mode (FTMS control point) with physics simulation based on parameters sent by Zwift and
  values you configure
* Virtual gearbox — use the Daum cockpit's buttons/jog wheel, or GPIO buttons, to shift gears

**Tested apps**
* Zwift — ERG mode working, SIM mode working, all signals working
* FulGaz — SIM mode working (no rpm)

## Known limitations

* On some Premium units, gear read/set (`M71`) and bike-type (`M72`) aren't available (see
  [Bike protocol](#bike-protocol)) — ergoFACE then uses a virtual gear, everything else (power, speed,
  cadence, ERG/SIM) works as usual. The bike's own display doesn't show that gear.
* The BLE device name updates once the protocol is detected (see `bike.name` in
  [Bike protocol](#bike-protocol)), but a Bluetooth client that already cached the device under its
  old name (e.g. from a previous version of ergoFACE) may keep showing that stale name until you
  forget/re-pair it.

## Roadmap

* Boot the Pi in access-point/hotspot mode so you can connect from a phone and enter your home
  Wi-Fi credentials, instead of editing config files by hand
* In-app update checker: pick an ergoFACE version, download and reboot from the web dashboard

## License

MIT — see [LICENSE](LICENSE).
