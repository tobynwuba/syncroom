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
// Usage: blackhole-capture [device-uid]   (default: BlackHole2ch_UID)
import AudioToolbox
import CoreAudio
import Foundation

func fail(_ m: String, _ s: OSStatus = 0) -> Never { FileHandle.standardError.write("bhcap: \(m) (\(s))\n".data(using: .utf8)!); exit(1) }
let targetUID = CommandLine.arguments.count > 1 ? CommandLine.arguments[1] : "BlackHole2ch_UID"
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
var maxFrames: UInt32 = 4096
s = AudioUnitSetProperty(au, kAudioUnitProperty_MaximumFramesPerSlice, kAudioUnitScope_Global, 0, &maxFrames, 4)
FileHandle.standardError.write("bhcap: set max frames \(s)\n".data(using: .utf8)!)
FileHandle.standardError.write("bhcap: client format \(fmt.mSampleRate) Hz, \(fmt.mChannelsPerFrame) ch, \(fmt.mBitsPerChannel) bit, flags \(fmt.mFormatFlags), \(bytesPerFrame) bytes/frame\n".data(using: .utf8)!)

let cap: UInt32 = 4096
let buf = UnsafeMutableRawPointer.allocate(byteCount: Int(cap) * 16, alignment: 16)
let gABL = AudioBufferList.allocate(maximumBuffers: 1)
gABL[0] = AudioBuffer(mNumberChannels: 2, mDataByteSize: cap * 16, mData: buf)
signal(SIGPIPE, SIG_IGN)
let cb: AURenderCallback = { _, flags, ts, bus, frames, _ in
  gABL[0].mDataByteSize = frames * UInt32(bytesPerFrame)
  let r = AudioUnitRender(gAU!, flags, ts, bus, frames, gABL.unsafeMutablePointer)
  if r != noErr { FileHandle.standardError.write("bhcap: render error \(r)\n".data(using: .utf8)!); return r }
  var p = gABL[0].mData!
  var left = Int(gABL[0].mDataByteSize)
  while left > 0 {
    let n = write(1, p, left)
    if n <= 0 { if errno == EINTR { continue }; exit(0) }  // reader gone
    left -= n; p = p + n
  }
  return noErr
}
var c = AURenderCallbackStruct(inputProc: cb, inputProcRefCon: nil)
s = AudioUnitSetProperty(au, kAudioOutputUnitProperty_SetInputCallback, kAudioUnitScope_Global, 0, &c, UInt32(MemoryLayout<AURenderCallbackStruct>.size))
if s != noErr { fail("set callback", s) }
s = AudioUnitInitialize(au)
if s != noErr { fail("initialize", s) }
s = AudioOutputUnitStart(au)
if s != noErr { fail("start", s) }
FileHandle.standardError.write("bhcap: capturing \(targetUID) (device \(dev))\n".data(using: .utf8)!)
dispatchMain()
