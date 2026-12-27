// blackhole-capture: capture BlackHole 2ch through a CoreAudio HAL input AudioUnit
// and write the captured samples to stdout in the device's native format
// (float32, stereo, at BlackHole's nominal sample rate; the helper follows the
// device format). blackhole-to-pipe.py converts that to s16le / 44.1 kHz.
//
// Why a HAL helper: ffmpeg's avfoundation input worked from an interactive shell
// but failed or hung when started by launchd. A HAL input AudioUnit avoids
// AVFoundation, but macOS still gates every CoreAudio input stream, virtual
// loopbacks included, behind the Microphone privacy permission. Grant Microphone
// access to this binary (it is launched directly by launchd).
//
// The real-time input callback never writes to stdout itself. If the reader
// (ffmpeg, and behind it OwnTone's pipe) stops draining, a blocking write() in
// the callback would stall CoreAudio and drop captured audio, which is heard as
// crackling once the flow resumes. Instead the callback copies whole frames into
// a lock-free single-producer/single-consumer ring buffer, and a dedicated
// writer thread drains that ring buffer to stdout. If the ring buffer fills up,
// the callback drops whole frames and keeps returning immediately.
//
// Usage: blackhole-capture [device-uid]   (default: BlackHole2ch_UID)
//        blackhole-capture --microphone-status [device-uid]
//
// --microphone-status reports this binary's macOS Microphone permission and
// exits, so setup can check it instead of guessing from capture output. Denied
// access can still let the audio unit start and deliver silence, so
// "bhcap: capturing" does not prove access was granted. The status is only
// meaningful when launchd starts the binary directly, as the bridge does: when
// a shell starts it, macOS reports the permission of the responsible app
// (Terminal, for example) instead.
import AudioToolbox
import AVFoundation
import CoreAudio
import Foundation
import Synchronization

func fail(_ m: String, _ s: OSStatus = 0) -> Never { FileHandle.standardError.write("bhcap: \(m) (\(s))\n".data(using: .utf8)!); exit(1) }
func note(_ m: String) { FileHandle.standardError.write("bhcap: \(m)\n".data(using: .utf8)!) }

func microphoneAccessName() -> String {
  switch AVCaptureDevice.authorizationStatus(for: .audio) {
  case .authorized: return "authorized"
  case .denied: return "denied"
  case .restricted: return "restricted"
  case .notDetermined: return "not-determined"
  @unknown default: return "unknown"
  }
}

let checkMicrophone = CommandLine.arguments.dropFirst().contains("--microphone-status")
let positionalArgs = CommandLine.arguments.dropFirst().filter { $0 != "--microphone-status" }
let targetUID = positionalArgs.first ?? "BlackHole2ch_UID"

if checkMicrophone {
  let initial = microphoneAccessName()
  note("microphone access \(initial)")
  if initial == "authorized" { exit(0) }
  if initial != "not-determined" { exit(2) }
  // Not decided yet. Ask macOS to prompt, and carry on to open the input
  // stream, which is what has prompted for this helper before. A thread
  // watches the status and exits once the user answers. Setup stops the job
  // when its own wait runs out.
  DispatchQueue.global().async {
    AVCaptureDevice.requestAccess(for: .audio) { _ in }
  }
  let watcher = Thread {
    while true {
      Thread.sleep(forTimeInterval: 0.5)
      let now = microphoneAccessName()
      if now != "not-determined" {
        note("microphone access \(now)")
        exit(now == "authorized" ? 0 : 2)
      }
    }
  }
  watcher.name = "blackhole-capture-microphone-status"
  watcher.start()
}
var t = AudioObjectPropertyAddress(mSelector: kAudioHardwarePropertyTranslateUIDToDevice, mScope: kAudioObjectPropertyScopeGlobal, mElement: kAudioObjectPropertyElementMain)
var uid = targetUID as CFString
var dev = AudioObjectID(0)
var sz = UInt32(MemoryLayout<AudioObjectID>.size)
let st = withUnsafePointer(to: &uid) { AudioObjectGetPropertyData(AudioObjectID(kAudioObjectSystemObject), &t, UInt32(MemoryLayout<CFString>.size), $0, &sz, &dev) }
if st != noErr || dev == 0 { fail("device \(targetUID) not found", st) }

var desc = AudioComponentDescription(componentType: kAudioUnitType_Output, componentSubType: kAudioUnitSubType_HALOutput, componentManufacturer: kAudioUnitManufacturer_Apple, componentFlags: 0, componentFlagsMask: 0)
guard let comp = AudioComponentFindNext(nil, &desc) else { fail("no HAL unit") }
var gAU: AudioUnit?
AudioComponentInstanceNew(comp, &gAU)
guard let au = gAU else { fail("instance") }
var one: UInt32 = 1, zero: UInt32 = 0
var s = AudioUnitSetProperty(au, kAudioOutputUnitProperty_EnableIO, kAudioUnitScope_Input, 1, &one, 4)
if s != noErr { fail("enable input", s) }
s = AudioUnitSetProperty(au, kAudioOutputUnitProperty_EnableIO, kAudioUnitScope_Output, 0, &zero, 4)
if s != noErr { fail("disable output", s) }
s = AudioUnitSetProperty(au, kAudioOutputUnitProperty_CurrentDevice, kAudioUnitScope_Global, 0, &dev, UInt32(MemoryLayout<AudioObjectID>.size))
if s != noErr { fail("set device", s) }
var devFmt = AudioStreamBasicDescription()
var dfs = UInt32(MemoryLayout<AudioStreamBasicDescription>.size)
s = AudioUnitGetProperty(au, kAudioUnitProperty_StreamFormat, kAudioUnitScope_Input, 1, &devFmt, &dfs)
FileHandle.standardError.write("bhcap: device input format \(devFmt.mSampleRate) Hz, \(devFmt.mChannelsPerFrame) ch, flags \(devFmt.mFormatFlags) (\(s))\n".data(using: .utf8)!)
var fmt = devFmt
fmt.mSampleRate = devFmt.mSampleRate
s = AudioUnitSetProperty(au, kAudioUnitProperty_StreamFormat, kAudioUnitScope_Output, 1, &fmt, UInt32(MemoryLayout<AudioStreamBasicDescription>.size))
if s != noErr {
  FileHandle.standardError.write("bhcap: 44.1 kHz client format rejected (\(s)); using device format\n".data(using: .utf8)!)
  fmt = devFmt
  s = AudioUnitSetProperty(au, kAudioUnitProperty_StreamFormat, kAudioUnitScope_Output, 1, &fmt, UInt32(MemoryLayout<AudioStreamBasicDescription>.size))
}
if s != noErr { fail("set format", s) }
let bytesPerFrame = Int(fmt.mBytesPerFrame)
if bytesPerFrame <= 0 { fail("unexpected bytes per frame \(bytesPerFrame)") }
var maxFrames: UInt32 = 4096
s = AudioUnitSetProperty(au, kAudioUnitProperty_MaximumFramesPerSlice, kAudioUnitScope_Global, 0, &maxFrames, 4)
FileHandle.standardError.write("bhcap: set max frames \(s)\n".data(using: .utf8)!)
FileHandle.standardError.write("bhcap: client format \(fmt.mSampleRate) Hz, \(fmt.mChannelsPerFrame) ch, \(fmt.mBitsPerChannel) bit, flags \(fmt.mFormatFlags), \(bytesPerFrame) bytes/frame\n".data(using: .utf8)!)

// Lock-free SPSC ring buffer. Only the CoreAudio callback advances `head`, and
// only the writer thread advances `tail`. Counters are monotonically increasing
// byte counts; the position in the buffer is counter % capacity.
final class FrameRing {
  let capacity: Int
  let frameBytes: Int
  let storage: UnsafeMutableRawPointer
  let head = Atomic<Int>(0)
  let tail = Atomic<Int>(0)
  let droppedBytes = Atomic<Int>(0)

  init(capacityBytes: Int, frameBytes: Int) {
    self.frameBytes = frameBytes
    self.capacity = max(frameBytes, (capacityBytes / frameBytes) * frameBytes)
    self.storage = UnsafeMutableRawPointer.allocate(byteCount: self.capacity, alignment: 16)
  }

  // Producer side (CoreAudio callback). Never blocks.
  func push(_ src: UnsafeRawPointer, byteCount: Int) {
    let bytes = (byteCount / frameBytes) * frameBytes  // whole frames only
    if bytes <= 0 { return }
    let h = head.load(ordering: .relaxed)
    let t = tail.load(ordering: .acquiring)
    let free = capacity - (h - t)
    var n = bytes
    if n > free { n = (max(0, free) / frameBytes) * frameBytes }
    if n < bytes { droppedBytes.wrappingAdd(bytes - n, ordering: .relaxed) }
    if n <= 0 { return }
    let start = h % capacity
    let first = min(n, capacity - start)
    memcpy(storage + start, src, first)
    if n > first { memcpy(storage, src + first, n - first) }
    head.store(h + n, ordering: .releasing)
  }

  // Consumer side (writer thread). Returns bytes copied into dst.
  func pop(into dst: UnsafeMutableRawPointer, maxBytes: Int) -> Int {
    let t = tail.load(ordering: .relaxed)
    let h = head.load(ordering: .acquiring)
    let n = min(h - t, (maxBytes / frameBytes) * frameBytes)
    if n <= 0 { return 0 }
    let start = t % capacity
    let first = min(n, capacity - start)
    memcpy(dst, storage + start, first)
    if n > first { memcpy(dst + first, storage, n - first) }
    return n
  }

  func consume(_ n: Int) {
    let t = tail.load(ordering: .relaxed)
    tail.store(t + n, ordering: .releasing)
  }

  func available() -> Int {
    head.load(ordering: .acquiring) - tail.load(ordering: .relaxed)
  }
}

// ~4 s of stereo float32 at 44.1 kHz: absorbs short scheduling hiccups without
// dropping, while bounding the delay added if the reader stalls and recovers.
let ringSeconds = 4.0
let ringBytes = Int((fmt.mSampleRate > 0 ? fmt.mSampleRate : 44100.0) * Double(bytesPerFrame) * ringSeconds)
let ring = FrameRing(capacityBytes: ringBytes, frameBytes: bytesPerFrame)
let wakeWriter = DispatchSemaphore(value: 0)

let cap: UInt32 = 4096
let buf = UnsafeMutableRawPointer.allocate(byteCount: Int(cap) * 16, alignment: 16)
let gABL = AudioBufferList.allocate(maximumBuffers: 1)
gABL[0] = AudioBuffer(mNumberChannels: fmt.mChannelsPerFrame, mDataByteSize: cap * 16, mData: buf)
signal(SIGPIPE, SIG_IGN)

let cb: AURenderCallback = { _, flags, ts, bus, frames, _ in
  gABL[0].mDataByteSize = frames * UInt32(bytesPerFrame)
  let r = AudioUnitRender(gAU!, flags, ts, bus, frames, gABL.unsafeMutablePointer)
  if r != noErr { FileHandle.standardError.write("bhcap: render error \(r)\n".data(using: .utf8)!); return r }
  if let p = gABL[0].mData {
    ring.push(p, byteCount: Int(gABL[0].mDataByteSize))
    wakeWriter.signal()
  }
  return noErr
}

// Writer thread: drains the ring buffer to stdout. It may block in write()
// when the reader stops draining; the callback keeps running regardless.
let outChunk = 65536
let outBuf = UnsafeMutableRawPointer.allocate(byteCount: outChunk, alignment: 16)
let writer = Thread {
  var reportedDropped = 0
  var lastReport = Date()
  while true {
    _ = wakeWriter.wait(timeout: .now() + .milliseconds(20))
    while ring.available() >= bytesPerFrame {
      let n = ring.pop(into: outBuf, maxBytes: outChunk)
      if n <= 0 { break }
      var p = outBuf
      var left = n
      while left > 0 {
        let w = write(1, p, left)
        if w < 0 && errno == EINTR { continue }
        if w <= 0 { exit(0) }  // reader gone
        left -= w; p = p + w
        ring.consume(w)
      }
    }
    let dropped = ring.droppedBytes.load(ordering: .relaxed)
    if dropped > reportedDropped && Date().timeIntervalSince(lastReport) >= 5 {
      note("stdout reader not draining; dropped \(dropped - reportedDropped) bytes (whole frames) since last report")
      reportedDropped = dropped
      lastReport = Date()
    }
  }
}
writer.name = "blackhole-capture-writer"
writer.qualityOfService = .userInteractive
writer.start()

var c = AURenderCallbackStruct(inputProc: cb, inputProcRefCon: nil)
s = AudioUnitSetProperty(au, kAudioOutputUnitProperty_SetInputCallback, kAudioUnitScope_Global, 0, &c, UInt32(MemoryLayout<AURenderCallbackStruct>.size))
if s != noErr { fail("set callback", s) }
s = AudioUnitInitialize(au)
if s != noErr { fail("initialize", s) }
s = AudioOutputUnitStart(au)
if s != noErr { fail("start", s) }
FileHandle.standardError.write("bhcap: capturing \(targetUID) (device \(dev))\n".data(using: .utf8)!)
dispatchMain()
