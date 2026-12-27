// coreaudio-id: print the current CoreAudio AudioObjectID of a device by its
// stable UID, or list every device when called with no argument.
//
// PulseAudio's module-coreaudio-device takes a numeric object_id, and those ids
// change across coreaudiod restarts and reboots, so start-pulseaudio.sh resolves
// the id from the UID every time it starts.
//
// Usage:
//   coreaudio-id [device-uid]   (e.g. coreaudio-id BuiltInHeadphoneOutputDevice)
//   coreaudio-id --local-output [--explain]
//       Print the UID of the built-in output that "This Mac (Local)" should
//       play through: the headphone/aux jack when something is plugged into it,
//       otherwise the built-in speakers. See chooseLocalOutput() below.
import CoreAudio
import Foundation
import IOKit

struct Device {
  let id: AudioObjectID
  let uid: String
  let name: String
  let inputs: Int
  let outputs: Int
  let transport: UInt32
}

let headphoneUID = "BuiltInHeadphoneOutputDevice"
let speakerUID = "BuiltInSpeakerDevice"

func str(_ id: AudioObjectID, _ sel: AudioObjectPropertySelector) -> String? {
  var a = AudioObjectPropertyAddress(mSelector: sel, mScope: kAudioObjectPropertyScopeGlobal, mElement: kAudioObjectPropertyElementMain)
  var size = UInt32(MemoryLayout<CFString?>.size)
  var s: Unmanaged<CFString>?
  let st = withUnsafeMutablePointer(to: &s) { AudioObjectGetPropertyData(id, &a, 0, nil, &size, $0) }
  guard st == noErr, let v = s else { return nil }
  return v.takeRetainedValue() as String
}
func u32(_ id: AudioObjectID, _ sel: AudioObjectPropertySelector) -> UInt32? {
  var a = AudioObjectPropertyAddress(mSelector: sel, mScope: kAudioObjectPropertyScopeGlobal, mElement: kAudioObjectPropertyElementMain)
  var v: UInt32 = 0
  var size = UInt32(MemoryLayout<UInt32>.size)
  guard AudioObjectGetPropertyData(id, &a, 0, nil, &size, &v) == noErr else { return nil }
  return v
}
func chans(_ id: AudioObjectID, _ scope: AudioObjectPropertyScope) -> Int {
  var a = AudioObjectPropertyAddress(mSelector: kAudioDevicePropertyStreamConfiguration, mScope: scope, mElement: kAudioObjectPropertyElementMain)
  var size: UInt32 = 0
  guard AudioObjectGetPropertyDataSize(id, &a, 0, nil, &size) == noErr, size > 0 else { return 0 }
  let buf = UnsafeMutableRawPointer.allocate(byteCount: Int(size), alignment: 16); defer { buf.deallocate() }
  guard AudioObjectGetPropertyData(id, &a, 0, nil, &size, buf) == noErr else { return 0 }
  let abl = UnsafeMutableAudioBufferListPointer(buf.assumingMemoryBound(to: AudioBufferList.self))
  return abl.reduce(0) { $0 + Int($1.mNumberChannels) }
}
func allDevices() -> [Device] {
  var a = AudioObjectPropertyAddress(mSelector: kAudioHardwarePropertyDevices, mScope: kAudioObjectPropertyScopeGlobal, mElement: kAudioObjectPropertyElementMain)
  var size: UInt32 = 0
  AudioObjectGetPropertyDataSize(AudioObjectID(kAudioObjectSystemObject), &a, 0, nil, &size)
  var ids = [AudioObjectID](repeating: 0, count: Int(size) / MemoryLayout<AudioObjectID>.size)
  AudioObjectGetPropertyData(AudioObjectID(kAudioObjectSystemObject), &a, 0, nil, &size, &ids)
  return ids.map { id in
    Device(id: id,
           uid: str(id, kAudioDevicePropertyDeviceUID) ?? "",
           name: str(id, kAudioObjectPropertyName) ?? "",
           inputs: chans(id, kAudioObjectPropertyScopeInput),
           outputs: chans(id, kAudioObjectPropertyScopeOutput),
           transport: u32(id, kAudioDevicePropertyTransportType) ?? 0)
  }
}
func defaultOutputUID() -> String? {
  guard let id = u32(AudioObjectID(kAudioObjectSystemObject), kAudioHardwarePropertyDefaultOutputDevice), id != 0 else { return nil }
  return str(id, kAudioDevicePropertyDeviceUID)
}

// BlackHole is the capture device for Spotify audio. Playing local output to it
// would feed the audio straight back into SyncRoom, so it is never chosen.
func isBlackHole(_ d: Device) -> Bool {
  return d.uid.range(of: "blackhole", options: .caseInsensitive) != nil
    || d.name.range(of: "blackhole", options: .caseInsensitive) != nil
}

// Headphone jack state from the built-in audio codec driver. On Apple Silicon
// Macs the codec publishes HPDetect in the IORegistry, and it tracks whether a
// plug is in the 3.5 mm jack. Returns nil when no codec reports it.
func headphoneJackFromRegistry() -> Bool? {
  var iterator: io_iterator_t = 0
  guard IORegistryCreateIterator(kIOMainPortDefault, kIOServicePlane, IOOptionBits(kIORegistryIterateRecursively), &iterator) == KERN_SUCCESS else { return nil }
  defer { IOObjectRelease(iterator) }
  var found: Bool? = nil
  while case let entry = IOIteratorNext(iterator), entry != 0 {
    if let prop = IORegistryEntryCreateCFProperty(entry, "HPDetect" as CFString, kCFAllocatorDefault, 0)?.takeRetainedValue() {
      if let b = prop as? Bool {
        found = (found ?? false) || b
      } else if let n = prop as? NSNumber {
        found = (found ?? false) || n.boolValue
      }
    }
    IOObjectRelease(entry)
  }
  return found
}

struct Choice {
  let uid: String
  let reason: String
}

// Picks the local output device:
// 1. SYNCROOM_LOCAL_OUTPUT_UID, if set and it names an output device that is
//    not BlackHole.
// 2. The headphone/aux jack, when the jack reports a plug (HPDetect), or when
//    this Mac has no built-in speakers.
// 3. The built-in speakers, when nothing is plugged into the jack.
// 4. When the jack state is unknown: the headphone jack if it is the macOS
//    default output, otherwise the built-in speakers.
// The headphone device can stay listed while nothing is plugged in, so its
// presence alone does not mean the jack is in use.
func chooseLocalOutput(_ devices: [Device], override: String?, jack: Bool?, defaultUID: String?) -> Choice? {
  let outputs = devices.filter { $0.outputs > 0 && !isBlackHole($0) }
  if let o = override?.trimmingCharacters(in: .whitespacesAndNewlines), !o.isEmpty {
    if outputs.contains(where: { $0.uid == o }) {
      return Choice(uid: o, reason: "SYNCROOM_LOCAL_OUTPUT_UID override")
    }
    FileHandle.standardError.write("coreaudio-id: ignoring SYNCROOM_LOCAL_OUTPUT_UID=\(o); not an available output device, or it is BlackHole\n".data(using: .utf8)!)
  }
  let headphone = outputs.first { $0.uid == headphoneUID }
  var speakers = outputs.first { $0.uid == speakerUID }
  if speakers == nil {
    // Older or unusual Macs: a built-in output whose name says speakers.
    speakers = outputs.first { $0.transport == kAudioDeviceTransportTypeBuiltIn && $0.uid != headphoneUID && $0.name.range(of: "speaker", options: .caseInsensitive) != nil }
  }
  switch (headphone, speakers) {
  case (nil, nil):
    return nil
  case (let h?, nil):
    return Choice(uid: h.uid, reason: "no built-in speakers found")
  case (nil, let s?):
    return Choice(uid: s.uid, reason: "no headphone/aux jack found")
  case (let h?, let s?):
    if let j = jack {
      return j ? Choice(uid: h.uid, reason: "headphone jack reports a plug (HPDetect)")
               : Choice(uid: s.uid, reason: "nothing plugged into the headphone jack (HPDetect)")
    }
    if defaultUID == h.uid {
      return Choice(uid: h.uid, reason: "jack state unknown; headphone jack is the macOS default output")
    }
    return Choice(uid: s.uid, reason: "jack state unknown; built-in speakers preferred")
  }
}

let args = CommandLine.arguments
if args.count > 1 && args[1] == "--local-output" {
  let devices = allDevices()
  var jack = headphoneJackFromRegistry()
  // Test hook: pretend the jack is plugged in, empty, or unreported.
  switch ProcessInfo.processInfo.environment["SYNCROOM_TEST_HEADPHONE_JACK"] ?? "" {
  case "connected": jack = true
  case "disconnected": jack = false
  case "unknown": jack = nil
  default: break
  }
  let def = defaultOutputUID()
  guard let c = chooseLocalOutput(devices, override: ProcessInfo.processInfo.environment["SYNCROOM_LOCAL_OUTPUT_UID"], jack: jack, defaultUID: def) else {
    FileHandle.standardError.write("coreaudio-id: no built-in output device found\n".data(using: .utf8)!)
    exit(1)
  }
  if args.contains("--explain") {
    let jackText = jack == nil ? "unknown" : (jack! ? "plugged in" : "nothing plugged in")
    print("device=\(c.uid)")
    print("reason=\(c.reason)")
    print("headphone_jack=\(jackText)")
    print("default_output=\(def ?? "")")
    for d in devices { print("seen\t\(d.uid)\t\(d.name)\tout=\(d.outputs)") }
  } else {
    print(c.uid)
  }
  exit(0)
}
let devices = allDevices()
for d in devices {
  if args.count > 1 {
    if d.uid == args[1] { print(d.id); exit(0) }
  } else {
    print("\(d.id)\t\(d.uid)\t\(d.name)\tin=\(d.inputs)\tout=\(d.outputs)")
  }
}
if args.count > 1 { exit(1) }
