import AVFoundation
import CoreAudio
@preconcurrency import ScreenCaptureKit

let online = CommandLine.arguments.contains("--online")
let checking = CommandLine.arguments.contains("--check")
let origin = DispatchTime.now().uptimeNanoseconds
func ms(_ nanos: UInt64) -> Int {
    Int((Int64(nanos) - Int64(origin)) / 1_000_000)
}
let output = DispatchQueue(label: "meeting.frames")
let slots = DispatchSemaphore(value: 100)
func emit(_ event: [String: Any]) {
    guard slots.wait(timeout: .now()) == .success else { return }
    output.async {
        defer { slots.signal() }
        if var data = try? JSONSerialization.data(withJSONObject: event) {
            data.append(10)
            FileHandle.standardOutput.write(data)
        }
    }
}

func property<T>(_ id: AudioObjectID, _ selector: AudioObjectPropertySelector, _ initial: T) -> T {
    var address = AudioObjectPropertyAddress(mSelector: selector, mScope: kAudioObjectPropertyScopeGlobal, mElement: 0)
    var size = UInt32(MemoryLayout<T>.size)
    var value = initial
    withUnsafeMutablePointer(to: &value) { ptr in
        _ = AudioObjectGetPropertyData(id, &address, 0, nil, &size, ptr)
    }
    return value
}
let host = AudioObjectID(kAudioObjectSystemObject)
func device(_ input: Bool) -> AudioObjectID {
    property(host, input ? kAudioHardwarePropertyDefaultInputDevice : kAudioHardwarePropertyDefaultOutputDevice, UInt32(0))
}
func physicalInput(_ id: AudioObjectID) -> Bool {
    guard id != 0 else { return false }
    let transport = property(id, kAudioDevicePropertyTransportType, UInt32(0))
    return [kAudioDeviceTransportTypeBuiltIn, kAudioDeviceTransportTypeUSB,
            kAudioDeviceTransportTypeBluetooth, kAudioDeviceTransportTypeBluetoothLE,
            kAudioDeviceTransportTypeThunderbolt].contains(transport)
}

func name(_ id: AudioObjectID) -> String {
    let value: Unmanaged<CFString>? = property(id, kAudioObjectPropertyName, nil)
    return value?.takeRetainedValue() as String? ?? ""
}

let format = AVAudioFormat(commonFormat: .pcmFormatInt16, sampleRate: 16000, channels: 1, interleaved: false)!
final class Frames {
    var converter: AVAudioConverter?
    let source: String
    let generation: Int
    init(_ source: String, _ generation: Int) {
        self.source = source
        self.generation = generation
    }
    func send(_ input: AVAudioPCMBuffer, _ time: Int) {
        if converter?.inputFormat != input.format {
            converter = AVAudioConverter(from: input.format, to: format)
        }
        let capacity = AVAudioFrameCount(ceil(Double(input.frameLength) * 16000 / input.format.sampleRate)) + 128
        guard let converter, let buffer = AVAudioPCMBuffer(pcmFormat: format, frameCapacity: capacity) else { return }
        // A tap can exceed the converter’s input request. Supply the rest within this timestamp.
        var offset: AVAudioFrameCount = 0
        var error: NSError?
        converter.convert(to: buffer, error: &error) { requested, status in
            let count = min(requested, input.frameLength - offset)
            guard count > 0 else {
                status.pointee = .noDataNow
                return nil
            }
            status.pointee = .haveData
            defer { offset += count }
            if count == input.frameLength { return input }
            guard let part = AVAudioPCMBuffer(pcmFormat: input.format, frameCapacity: count) else { return nil }
            part.frameLength = count
            let stride = Int(input.format.streamDescription.pointee.mBytesPerFrame)
            let sources = UnsafeMutableAudioBufferListPointer(input.mutableAudioBufferList)
            let destinations = UnsafeMutableAudioBufferListPointer(part.mutableAudioBufferList)
            for (src, dst) in zip(sources, destinations) {
                memcpy(dst.mData!, src.mData!.advanced(by: Int(offset) * stride), Int(count) * stride)
            }
            return part
        }
        guard error == nil, buffer.frameLength > 0, let samples = buffer.int16ChannelData else { return }
        let data = Data(bytes: samples[0], count: Int(buffer.frameLength) * 2)
        emit(["source":source, "generation":generation, "time":time, "pcm":data.base64EncodedString()])
    }
}

final class SystemAudio: NSObject, SCStreamOutput, SCStreamDelegate, @unchecked Sendable {
    let frames: Frames
    init(_ generation: Int) { frames = Frames("system", generation) }
    func stream(_ stream: SCStream, didOutputSampleBuffer sample: CMSampleBuffer, of type: SCStreamOutputType) {
        guard type == .audio, sample.isValid, sample.numSamples > 0, sample.presentationTimeStamp.isNumeric, sample.presentationTimeStamp.seconds >= 0, let description = sample.formatDescription else { return }
        let format = AVAudioFormat(cmAudioFormatDescription: description)
        guard let audio = AVAudioPCMBuffer(pcmFormat: format, frameCapacity: AVAudioFrameCount(sample.numSamples)) else { return }
        audio.frameLength = audio.frameCapacity
        guard CMSampleBufferCopyPCMDataIntoAudioBufferList(sample, at: 0, frameCount: Int32(sample.numSamples),
              into: audio.mutableAudioBufferList) == noErr else { return }
        frames.send(audio, ms(UInt64(sample.presentationTimeStamp.seconds * 1e9)))
    }
}

var engine: AVAudioEngine?
var retiring: AVAudioEngine?
func retire() {
    retiring?.stop()
    retiring = nil
}
var inputID: UInt32 = 0
var inputRate = 0.0
var micGeneration = 0
var stream: SCStream?
var receiver: SystemAudio?
var systemGeneration = 0
func microphone(_ force: Bool = false) {
    let id = device(true)
    guard physicalInput(id) else {
        retire()
        engine?.stop()
        engine = nil
        inputID = 0
        emit(["error":"source"])
        return
    }
    let rate = property(id, kAudioDevicePropertyNominalSampleRate, 0.0)
    if !force && id == inputID && rate == inputRate && engine?.isRunning == true { return }
    guard rate > 0 else { return }
    let next = AVAudioEngine()
    let node = next.inputNode
    var selected = id
    guard let unit = node.audioUnit,
        AudioUnitSetProperty(unit, kAudioOutputUnitProperty_CurrentDevice, kAudioUnitScope_Global, 0,
                             &selected, UInt32(MemoryLayout<UInt32>.size)) == noErr else { return }
    let source = node.outputFormat(forBus: 0)
    guard source.channelCount > 0, source.sampleRate > 0 else { return }
    micGeneration += 1
    let token = micGeneration
    let frames = Frames("mic", token)
    let label = name(id)
    var first = true
    node.installTap(onBus: 0, bufferSize: 1024, format: source) { buffer, stamp in
        guard stamp.isHostTimeValid, buffer.frameLength > 0 else { return }
        if first {
            first = false
            DispatchQueue.main.async {
                guard token == micGeneration else { return }
                emit(["mic":label, "generation":token])
                retire()
            }
        }
        frames.send(buffer, ms(AudioConvertHostTimeToNanos(stamp.hostTime)))
    }
    do { try next.start() } catch { return }
    retire()
    retiring = engine
    engine = next
    inputID = id
    inputRate = rate
    DispatchQueue.main.asyncAfter(deadline: .now() + 1) {
        if token == micGeneration { retire() }
    }
}

func systemAudio() {
    systemGeneration += 1
    let token = systemGeneration
    stream?.stopCapture(completionHandler: nil)
    stream = nil
    Task {
        do {
            let content = try await SCShareableContent.excludingDesktopWindows(false, onScreenWindowsOnly: true)
            guard let display = content.displays.first else { return }
            let filter = SCContentFilter(display: display, excludingWindows: [])
            let config = SCStreamConfiguration()
            config.capturesAudio = true
            config.sampleRate = 16000
            config.channelCount = 1
            config.width = 2
            config.height = 2
            config.minimumFrameInterval = CMTime(seconds: 1, preferredTimescale: 1)
            let sink = SystemAudio(token)
            let next = SCStream(filter: filter, configuration: config, delegate: sink)
            try next.addStreamOutput(sink, type: .audio, sampleHandlerQueue: DispatchQueue(label: "meeting.system"))
            DispatchQueue.main.async {
                guard token == systemGeneration else { return }
                receiver = sink
                stream = next
                next.startCapture { error in
                    if error != nil { emit(["error":"source"]) }
                }
            }
        } catch { emit(["error":"permission"]) }
    }
}

func refresh() {
    microphone()
    if online {
        let id = device(false)
        if id == 0 { emit(["error":"source"]) }
        else { emit(["output":name(id)]) }
    }
}
func start() {
    for selector in [kAudioHardwarePropertyDefaultInputDevice, kAudioHardwarePropertyDefaultOutputDevice, kAudioHardwarePropertyDevices] {
        var address = AudioObjectPropertyAddress(mSelector: selector, mScope: kAudioObjectPropertyScopeGlobal, mElement: 0)
        AudioObjectAddPropertyListenerBlock(host, &address, .main) { _, _ in refresh() }
    }
    refresh()
    if online { systemAudio() }
    Timer.scheduledTimer(withTimeInterval: 1, repeats: true) { _ in refresh() }
}
if checking {
    guard AVCaptureDevice.authorizationStatus(for: .audio) == .authorized,
          !online || CGPreflightScreenCaptureAccess() else { exit(2) }
    exit(physicalInput(device(true)) && (!online || device(false) != 0) ? 0 : 3)
}
FileHandle.standardInput.readabilityHandler = { handle in
    let data = handle.availableData
    if data.isEmpty {
        handle.readabilityHandler = nil
        DispatchQueue.main.async {
            engine?.stop()
            retire()
            stream?.stopCapture(completionHandler: nil)
            output.sync {}
            exit(0)
        }
        return
    }
    DispatchQueue.main.async {
        if data.contains(109) { microphone(true) }
        if online && data.contains(115) { systemAudio() }
    }
}
AVCaptureDevice.requestAccess(for: .audio) { granted in
    DispatchQueue.main.async {
        guard granted, !online || CGPreflightScreenCaptureAccess() || CGRequestScreenCaptureAccess() else {
            emit(["error":"permission"])
            return
        }
        start()
    }
}
RunLoop.main.run()
