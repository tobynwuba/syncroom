// coreaudio-id: print the current CoreAudio AudioObjectID of a device by its
// stable UID, or list every device when called with no argument.
//
// PulseAudio's module-coreaudio-device takes a numeric object_id, and those ids
// change across coreaudiod restarts and reboots, so start-pulseaudio.sh resolves
// the id from the UID every time it starts.
//
// Usage: coreaudio-id [device-uid]   (e.g. coreaudio-id BuiltInHeadphoneOutputDevice)
import CoreAudio
import Foundation
func str(_ id: AudioObjectID, _ sel: AudioObjectPropertySelector) -> String? {
  var a = AudioObjectPropertyAddress(mSelector: sel, mScope: kAudioObjectPropertyScopeGlobal, mElement: kAudioObjectPropertyElementMain)
  var size = UInt32(MemoryLayout<CFString?>.size)
  var s: Unmanaged<CFString>?
  let st = withUnsafeMutablePointer(to: &s) { AudioObjectGetPropertyData(id, &a, 0, nil, &size, $0) }
  guard st == noErr, let v = s else { return nil }
  return v.takeRetainedValue() as String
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
var a = AudioObjectPropertyAddress(mSelector: kAudioHardwarePropertyDevices, mScope: kAudioObjectPropertyScopeGlobal, mElement: kAudioObjectPropertyElementMain)
var size: UInt32 = 0
AudioObjectGetPropertyDataSize(AudioObjectID(kAudioObjectSystemObject), &a, 0, nil, &size)
var ids = [AudioObjectID](repeating: 0, count: Int(size) / MemoryLayout<AudioObjectID>.size)
AudioObjectGetPropertyData(AudioObjectID(kAudioObjectSystemObject), &a, 0, nil, &size, &ids)
let args = CommandLine.arguments
for id in ids {
  let uid = str(id, kAudioDevicePropertyDeviceUID) ?? ""
  if args.count > 1 {
    if uid == args[1] { print(id); exit(0) }
  } else {
    print("\(id)\t\(uid)\t\(str(id, kAudioObjectPropertyName) ?? "")\tin=\(chans(id, kAudioObjectPropertyScopeInput))\tout=\(chans(id, kAudioObjectPropertyScopeOutput))")
  }
}
if args.count > 1 { exit(1) }
