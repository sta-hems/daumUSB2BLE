# Daum Spec for Claude (merged) — PDF = v1.0, incyclist = truth

Goal: extend `zoehneto/daumUSB2BLE` (today Classic 8008 TRS only, `USB/daumUSB.js`) to Classic + Premium (serial + TCP/IP) as `incyclist/devices` does and 100% works.

Rule: `SP-KOMM-PM1.pdf` is normative for Premium. Where PDF is vague/buggy, follow `incyclist/devices` exactly (paths below). Classic is NOT in the PDF — `incyclist/src/serial/daum/classic/` IS the spec.

## 1. Which protocol for which bike

- Classic binary (no SOH/ETB/ACK): 8008 TRS, TRS Pro, TRS3, 8080, Cardio, Fitness, Vita De Luxe, Therapie, ergo_lyps Cardio Pro. This is what `daumUSB.js` already speaks.
- Premium ASCII (this PDF): premium/medical series, SW>=1.316 (X70/L70>=1.380, M71/M72>=2.000). Serial `9600 8N1` AND TCP `host:51955`.
- Auto-detect: try Premium `V00` first; on `ACKTimeout`/no data fall back to Classic `0x11`.

## 2. Premium wire (PDF + incyclist fixes)

Packet: `01 <H0 H1 H2 e.g. 'S23'> <data> <CHK0 CHK1> 17`
`CHK = sum(ascii(header)+ascii(data)) % 100` as 2-digit ASCII. SOH/ETB excluded. Impl: `premium/utils.ts:97-127 buildMessage(),checkSum()`.
Data sep: numbers by space, strings by `GS=0x1D`. Reply always echoes same header, else nearest value.

Flow (PDF p.5 + `premium/comms.ts:142-335`): `write(msg)` → wait ACK `06` (timeout 11000, retry 5x, `sleep 100` on NAK `15`) → wait Response (timeout 10000) → PC sends `06`. On bad checksum PC sends `15`, bike resends (max 5). Byte parser `onData()` handles `06/15/01/17`, `partialCmd`, split packets. Do NOT use `InterByteTimeoutParser` for Premium; use raw `sp.on('data')` loop.

Escape ONLY for M70 binary: `12→22 12, 22→22 22, 01→22 11, 17→22 27, 06→22 16, 15→22 25` (`bin2esc/esc2bin`, `utils.ts:45-94`).

Example: `V00` → TX `01 56 30 30 37 39 17` (`'V00'+'79'`), RX data `201` = v2.01. `S23 100W` → TX `01 53 32 33 31 30 30 2E 30 30 CHK 17`.

## 3. Premium commands to implement (bike only, ignore run `S00-S04/A00/A01/E00/E01/I00`)

```
V00 → '201'                        getProtocolVersion() premium/comms.ts:360
V70 → 'Version 1.380'              getDashboardVersion()
Y00 → 0=run,2=bike,7=lyps         getDeviceType()
S20 0/1  load control off/on       setLoadControl(bool), getLoadControl() — set 1 before ERG
S21 → %4.1f rpm | S22 BF rpm       get/set rpm (rarely used)
S23 BF %5.2f watt, e.g. '100.00'   setPower(p)=sendStr('S23'+p.toFixed(2))→parseInt; getPower()=sendStr('S23')
M71 BF %u gear                     setGear/getGear() clamp 1..28
M72 BF %u 0=allround,1=race,2=mtb  get/setActualBikeType() (triathlon→1)
X70 → 13x GS fields                getTrainingData()→parseTrainingData() (below)
F00 0/off,1-250=0.1-25s STOP-safe  optional safety timeout
M70 binary                         setPerson + EPP upload (below)
```

X70 parse (`utils.ts:272-301`): `split(0x1D)` →
`0 time[s] int, 1 hr int, 2 speed[m/s!] float*3.6→km/h, 3 slope% float, 4 dist[m] int, 5 rpm float, 6 power[W] int, 7 physkJ-, 8 realkJ-, 9 torque-, 10 gear+1 int→gear-1 (0=undef), 11 on/off-, 12 rpmStatus-`. `isPedalling=rpm>0`; if false force `power=0/speed=0` (bike idles at 25W). Handle `dist` overflow: if `new<old`, keep offset (`premium-standard.ts:64-73`).

M70 (`comms.ts:468-688`): `buf=[I16LE cmd,U16LE len,data]` → `sendBinary('M70',bin2esc(buf))` → `esc2bin()`. Cmds: `7 PERSON_SET (136B `getPersonData()`: 4x28B zero-limits but slope=-100=float disabled + I32 sex 1M/2F + I32 age + I32 height + F32 weight + F32 0 + U32 1)`, `8 BEGIN→8, 9 NEW(40B header+wBits 2 if lapMode +eppSize)+epp(`routeToEpp()`: 376+12*n, FILETIME+name64+desc256+0x10+min/max/count/sampleRate/0x01) →9, 10 CONTINUE 512B `[I32 size,I32 offset,chunk]` →10+1+1, 11 END→11, 12 START(I16 id)→12`. `setTargetSlope=noop` — SIM without EPP uses S23/M71 in ERG mode.

Startup Premium (`adapter.ts:164-275`, retries 5x1500ms): `connect()→Y00→V00→[if route&&eppSupport: programUpload()+startProgram(id)]→[if setPersonSupport: setPerson(user)]→[if !eppSupport: setGear(10)]→poll X70 1000ms`. Scan check: `Y00+V00`.

TCP (`bindings/tcp.ts`, `adapter.ts:46-70`): path `host:port` (normalize `002→2`), `net.Socket` with same `write/read` API, `getBaudRate()=9600`, scan /24 + `127.0.0.x` with 1000ms connect timeout.

## 4. Classic (incyclist = spec, keep current daumUSB.js, add missing)

`classic/comms.ts:140-282`, timeout 2000ms, `resp[0]==cmd` else flush+throw, `utils.ts:92-115`:

```
10+bike→[10,bike,ver] 3B | 11→[11,bikeNo] 2B | 73+bike→[73,bike,serial8B,cockpit] 11B (cockpit:10 Cardio,20 Fitness,30 Vita,40 8008,42 8008TRS,50 8080,60 Therapie,100 TRSPro,160 TRS3,141 lypsPro)
12 reset 2B | 21 start→ped? 3B | 22 stop 3B | 23+bike+prog→[23,bike,prog,ped] 4B
69+bike+0+0+val (race/tria 0, mtb 1) 3B | 24+bike+0+age+sex(M0/F1/2)+len+weight+10+0+0+3+160+0+0+0+0 16B + echo-verify (except idx10: 400W cap 80 ok) | 40+bike→19B runData | 53+bike+gear1-28 3B | 51+bike+round(W/5) 25-800W 3B | 55+bike+FloatLE slope 6B
runData 19B: [40,bike,prog,person,ped(>0),power/5,rpm,speedInt,distL,distH,0,0,0,0,hr,0,gear,0,0]; power=data[5]*5, rpm=data[6], hr=data[14], dist=(d9*256+d8)*100, time=(d11*256+d10), gear=data[16]
```

Startup Classic (`adapter.ts:118-225`): `reset→setProg(0)→setPerson→setBikeType→startProg→setGear→{slope:0}→runData→poll 0x40 500-1000ms`.

Physics both: `calculations.ts:124-140 calculateSpeedDaum`: race `210*(1.75+(g-1)*0.098767)*rpm*0.0006`, mtb `185*(0.67+(g-1)*0.1485)*rpm*0.0006`; `calculatePower(m,v,slope)`: `0.5*1.2041*cwA(race.35/tria.29/mtb.57)*v³+(sin(atan(s/100))+0.0036)*m*9.80665*v`. Today `daumSIM.js` uses `p=1.225,e=0.97` — unify, keep `maxGrade 16` clamp + `0W if rpm==0 && !ERG`.

## 5. Build this in daumUSB2BLE

1. `config.yml`: add `bike:{protocol:classic|premium|auto, transport:serial|tcpip, host, port:51955}` + `user:{sex,age,length,weight}` + `bikeType:race|mountain|allround`. Keep 9600 8N1.
2. New `USB/daumPremium.js` (copy `premium/comms.ts+utils.ts`): framer, ACK/NAK, `V00/Y00/S20/S23/M71/M72/X70/M70-PERSON_SET`. Reuse `daumUSB.js` queue for Classic only.
3. Complete Classic: add `0x12/0x21/0x22/0x24/0x69/0x73/0x55` + startup order above + cockpit table.
4. Poll: Classic `0x40`/500ms, Premium `X70`/1000ms → same `{speed,rpm,gear,power}` emitter for BLE FTMS/CPS (`BLE/daumBLE.js` unchanged, rename advertised `Daum <cockpit>` / `Daum8i (host)`).
5. ERG: `S20=1` then `S23` (premium) / `0x51` (classic). SIM: keep `daumSIM.physics()` → power write; EPP upload optional phase 2.
6. Test: mirror `test/daumUSB_test_*.js` with `test/daumPremium_test_*.js` using mock vectors above; verify `01..17/06/15` flows + `X70` GS parse + TCP `host:port`.

## Appendix A — Full PDF function table (so no PDF needed)

Same framing/checksum/ACK for all. `AF=request(no data), BF=command(with data), AW=reply(same header)`. bike/lyps/run = device filter.

```
V00 AF/AW all %3u → '201'=v2.01
V70 AF/AW all %s → cockpit SW e.g. 'Version 1.380'
Y00 AF/AW all %1u → 0=run, 2=bike, 7=lyps
F00 AF/BF/AW all %u → 0=off, 1-250=safety STOP timeout 0.1-25s (zehntelsek)
T00/T10 AF/AW all %02u:%02u:%02u → h:m:s training time
P00 AF/AW all %1u → 0/1 pulse valid | P01 AF/AW all %u → bpm
U10 AF/BF/AW all %c%c → key sim: [+=faster,-=slower,U=up,D=down,E=start/enter,F=emerg,S=stop]+[P=pressed,R=released]
Z00 AF/AW all %u → 0=no error
S00 AF/AW run %1u 0=stop,1=start,2=pause | S01 AF/AW run %4.2f m/s | S02 AF/BF/AW run %4.2f m/s set | S03 AF/AW run %1u 0=normal,1=emerg | S04 AF/AW run %4.2f max m/s
A00 AF/BF/AW run %1u ramp 0..max: 0=none,1=131s,2=66s,3=33s,4=16s,5=8s,6=5s,7=3s (applies after next S02)
A01 AF/BF/AW run %u 0-65535 added/10ms to internal speed (max 65535, send after S02, DANGEROUS)
D00 AF/AW all %6u dist m | E00 AF/AW run %6u 0/1 slope-hw? | E01 AF/AW run %3.1f slope% | I00 AF/AW run %1u 0/1 slope-settable?
X00 AF/AW all %u GS %u GS %4.2f GS %3.1f GS %u GS SPACE → time[s], pulse[1/s], speed[m/s], slope%, dist[m] (SPACE=new interval, 32-bit)
X70 see §3 (bike poll to use) | S20/S21/S22/S23 see §3 | L70 AF/BF/AW all %c GS %5.2f GS %5.2f GS %5.2f → type L=HR,S=speed,W=watt,E=slope,A=accel + min+max+default (>=1.380)
M70 reserved binary (>=2.000, see §3) | M71 gear / M72 bike-type see §3
```

Serial: 9600 8N1, buffer>=256B. Bad ETB: RX discards after 10s, TX retries after 11s, max 5 tries.
