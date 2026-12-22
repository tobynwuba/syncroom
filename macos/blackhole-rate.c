// blackhole-rate: read, or set, the nominal sample rate of BlackHole 2ch.
// Uses only device property get/set (no audio IO, so no Microphone permission).
//   blackhole-rate            print current nominal rate
//   blackhole-rate 44100      set nominal rate to 44100 and print the result
#include <CoreAudio/CoreAudio.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

static AudioObjectID find_device(const char *uid) {
    AudioObjectPropertyAddress a = { kAudioHardwarePropertyDevices,
        kAudioObjectPropertyScopeGlobal, kAudioObjectPropertyElementMain };
    UInt32 size = 0;
    if (AudioObjectGetPropertyDataSize(kAudioObjectSystemObject, &a, 0, NULL, &size)) return 0;
    int n = size / sizeof(AudioObjectID);
    AudioObjectID *ids = malloc(size);
    if (AudioObjectGetPropertyData(kAudioObjectSystemObject, &a, 0, NULL, &size, ids)) { free(ids); return 0; }
    AudioObjectID found = 0;
    for (int i = 0; i < n; i++) {
        AudioObjectPropertyAddress u = { kAudioDevicePropertyDeviceUID,
            kAudioObjectPropertyScopeGlobal, kAudioObjectPropertyElementMain };
        CFStringRef s = NULL; UInt32 ss = sizeof(s);
        if (AudioObjectGetPropertyData(ids[i], &u, 0, NULL, &ss, &s) == 0 && s) {
            char buf[256];
            if (CFStringGetCString(s, buf, sizeof(buf), kCFStringEncodingUTF8) && strcmp(buf, uid) == 0) found = ids[i];
            CFRelease(s);
        }
        if (found) break;
    }
    free(ids);
    return found;
}

int main(int argc, char **argv) {
    const char *uid = "BlackHole2ch_UID";
    AudioObjectID dev = find_device(uid);
    if (!dev) { fprintf(stderr, "blackhole-rate: %s not found\n", uid); return 2; }
    AudioObjectPropertyAddress r = { kAudioDevicePropertyNominalSampleRate,
        kAudioObjectPropertyScopeGlobal, kAudioObjectPropertyElementMain };
    Float64 rate = 0; UInt32 sz = sizeof(rate);
    if (AudioObjectGetPropertyData(dev, &r, 0, NULL, &sz, &rate)) { fprintf(stderr, "blackhole-rate: read failed\n"); return 3; }
    if (argc >= 2) {
        Float64 want = atof(argv[1]);
        if (rate != want) {
            Boolean settable = false;
            AudioObjectIsPropertySettable(dev, &r, &settable);
            OSStatus st = AudioObjectSetPropertyData(dev, &r, 0, NULL, sizeof(want), &want);
            if (st) { fprintf(stderr, "blackhole-rate: set %.1f failed (status %d, settable %d)\n", want, (int)st, settable); return 4; }
            // The change is applied asynchronously by coreaudiod; poll briefly.
            for (int i = 0; i < 50; i++) {
                usleep(100000);
                sz = sizeof(rate);
                AudioObjectGetPropertyData(dev, &r, 0, NULL, &sz, &rate);
                if (rate == want) break;
            }
        }
        printf("%.1f\n", rate);
        return rate == want ? 0 : 5;
    }
    // Also list available rates when just reading.
    printf("%.1f\n", rate);
    AudioObjectPropertyAddress av = { kAudioDevicePropertyAvailableNominalSampleRates,
        kAudioObjectPropertyScopeGlobal, kAudioObjectPropertyElementMain };
    UInt32 asz = 0;
    if (AudioObjectGetPropertyDataSize(dev, &av, 0, NULL, &asz) == 0) {
        int n = asz / sizeof(AudioValueRange);
        AudioValueRange *rg = malloc(asz);
        if (AudioObjectGetPropertyData(dev, &av, 0, NULL, &asz, rg) == 0)
            for (int i = 0; i < n; i++) fprintf(stderr, "available: %.1f - %.1f\n", rg[i].mMinimum, rg[i].mMaximum);
        free(rg);
    }
    return 0;
}
