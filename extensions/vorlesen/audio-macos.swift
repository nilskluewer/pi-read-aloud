import AVFoundation
import CoreAudio
import Foundation
import os

// Binary framed protocol (1-byte type + 4-byte UInt32 LE length + payload)
// Stdin  (Node -> Swift): 1=AUDIO(24kHz PCM16LE), 2=CLEAR, 3=FLUSH, 4=MUTE(1B), 5=HEADPHONES(1B), 6=STOP
// Stdout (Swift -> Node): 1=MIC_PCM(16kHz PCM16LE), 2=READY("1|device" or "0|device"), 3=ERROR(UTF-8 message)

enum InType: UInt8 {
    case audio = 1
    case clear = 2
    case flush = 3
    case mute = 4
    case headphones = 5
    case stop = 6
}

enum OutType: UInt8 {
    case micPcm = 1
    case ready = 2
    case error = 3
}

final class FrameWriter {
    private let lock = OSAllocatedUnfairLock()
    private let handle = FileHandle.standardOutput

    func send(_ type: OutType, payload: Data = Data()) {
        var bytes = Data(capacity: 5 + payload.count)
        bytes.append(type.rawValue)
        var length = UInt32(payload.count).littleEndian
        withUnsafeBytes(of: &length) { bytes.append(contentsOf: $0) }
        if !payload.isEmpty {
            bytes.append(payload)
        }
        let frame = bytes
        lock.withLock {
            handle.write(frame)
        }
    }

    func sendText(_ type: OutType, _ text: String) {
        send(type, payload: Data(text.utf8))
    }
}

final class PlaybackRing {
    private let capacity = 24_000 * 120 // 120 seconds at 24 kHz
    private let buffer: UnsafeMutablePointer<Float>
    private var lock = os_unfair_lock()
    private var readIndex = 0
    private var writeIndex = 0
    private var count = 0
    private var buffering = true
    private var threshold = 2400 // 100 ms pre-buffer at 24 kHz
    private var waitSamples = 0
    private let maxWait = 3600 // 150 ms max wait for short utterances
    private var fadeIn = 0
    private var fadeSamples = 0
    private var lastOut: Float = 0

    init() {
        buffer = UnsafeMutablePointer<Float>.allocate(capacity: capacity)
        buffer.initialize(repeating: 0, count: capacity)
    }

    deinit {
        buffer.deallocate()
    }

    func push(pcm16LE data: Data) {
        let samples = data.count / 2
        guard samples > 0 else { return }
        os_unfair_lock_lock(&lock)
        data.withUnsafeBytes { raw in
            let bytes = raw.bindMemory(to: UInt8.self)
            for i in 0..<samples {
                let lo = UInt16(bytes[i * 2])
                let hi = UInt16(bytes[i * 2 + 1])
                let signed = Int16(bitPattern: lo | (hi << 8))
                if count == capacity {
                    readIndex = (readIndex + 1) % capacity
                    count -= 1
                }
                buffer[writeIndex] = Float(signed) / 32768.0
                writeIndex = (writeIndex + 1) % capacity
                count += 1
            }
        }
        os_unfair_lock_unlock(&lock)
    }

    func clear() {
        os_unfair_lock_lock(&lock)
        readIndex = 0
        writeIndex = 0
        count = 0
        buffering = true
        threshold = 2400
        waitSamples = 0
        fadeSamples = abs(lastOut) > 1e-4 ? 128 : 0
        os_unfair_lock_unlock(&lock)
    }

    func flush() {
        os_unfair_lock_lock(&lock)
        if buffering && count > 0 {
            threshold = 1
        }
        os_unfair_lock_unlock(&lock)
    }

    func pull(into out: UnsafeMutablePointer<Float>, frames: Int) {
        os_unfair_lock_lock(&lock)
        for i in 0..<frames {
            if fadeSamples > 0 {
                fadeSamples -= 1
                let s = lastOut * (Float(fadeSamples) / 128.0)
                out[i] = s
                if fadeSamples == 0 { lastOut = 0 }
                continue
            }
            if buffering {
                if count > 0 { waitSamples += 1 } else { waitSamples = 0 }
                if count < threshold && !(count > 0 && waitSamples >= maxWait) {
                    out[i] = 0
                    continue
                }
                buffering = false
                waitSamples = 0
                threshold = 2400
                fadeIn = 0
            }
            if count == 0 {
                buffering = true
                threshold = 2400
                waitSamples = 0
                fadeSamples = abs(lastOut) > 1e-4 ? 128 : 0
                if fadeSamples > 0 {
                    fadeSamples -= 1
                    let s = lastOut * (Float(fadeSamples) / 128.0)
                    out[i] = s
                    if fadeSamples == 0 { lastOut = 0 }
                } else {
                    out[i] = 0
                }
                continue
            }
            var sample = buffer[readIndex]
            readIndex = (readIndex + 1) % capacity
            count -= 1
            if fadeIn < 64 {
                sample *= Float(fadeIn) / 64.0
                fadeIn += 1
            }
            out[i] = sample
            lastOut = sample
        }
        os_unfair_lock_unlock(&lock)
    }
}

func defaultInputDeviceName() -> String {
    var deviceID = AudioDeviceID(kAudioObjectUnknown)
    var size = UInt32(MemoryLayout<AudioDeviceID>.size)
    var addr = AudioObjectPropertyAddress(
        mSelector: kAudioHardwarePropertyDefaultInputDevice,
        mScope: kAudioObjectPropertyScopeGlobal,
        mElement: kAudioObjectPropertyElementMain
    )
    guard AudioObjectGetPropertyData(AudioObjectID(kAudioObjectSystemObject), &addr, 0, nil, &size, &deviceID) == noErr,
          deviceID != kAudioObjectUnknown else {
        return "Default microphone"
    }
    var name: Unmanaged<CFString>?
    var nameSize = UInt32(MemoryLayout<Unmanaged<CFString>?>.size)
    var nameAddr = AudioObjectPropertyAddress(
        mSelector: kAudioDevicePropertyDeviceNameCFString,
        mScope: kAudioObjectPropertyScopeGlobal,
        mElement: kAudioObjectPropertyElementMain
    )
    guard AudioObjectGetPropertyData(deviceID, &nameAddr, 0, nil, &nameSize, &name) == noErr,
          let cfName = name?.takeRetainedValue() else {
        return "Default microphone"
    }
    return cfName as String
}

final class AudioSession {
    private let writer: FrameWriter
    let ring = PlaybackRing()
    private let muteLock = OSAllocatedUnfairLock(initialState: false)
    private var engine: AVAudioEngine?
    private var headphones = false

    // Downsampler state (accessed exclusively on input tap queue)
    private var outSamples = [Int16](repeating: 0, count: 1600)
    private var outIndex = 0
    private var sum: Double = 0
    private var sampleCount = 0
    private var phase: Double = 0

    init(writer: FrameWriter) {
        self.writer = writer
    }

    func setMuted(_ muted: Bool) {
        muteLock.withLock { $0 = muted }
    }

    private func buildAndStart(voiceProcessing: Bool) throws {
        stop()
        outIndex = 0
        sum = 0
        sampleCount = 0
        phase = 0

        let eng = AVAudioEngine()
        let inputNode = eng.inputNode
        if voiceProcessing {
            try inputNode.setVoiceProcessingEnabled(true)
        }

        let playFormat = AVAudioFormat(commonFormat: .pcmFormatFloat32, sampleRate: 24_000, channels: 1, interleaved: false)!
        let ringRef = self.ring
        let sourceNode = AVAudioSourceNode(format: playFormat) { _, _, frameCount, audioBufferList -> OSStatus in
            let abl = UnsafeMutableAudioBufferListPointer(audioBufferList)
            if let first = abl.first, let ptr = first.mData?.assumingMemoryBound(to: Float.self) {
                ringRef.pull(into: ptr, frames: Int(frameCount))
            }
            return noErr
        }

        eng.attach(sourceNode)
        eng.connect(sourceNode, to: eng.mainMixerNode, format: playFormat)

        inputNode.installTap(onBus: 0, bufferSize: 1024, format: nil) { [weak self] buffer, _ in
            guard let self else { return }
            let muted = self.muteLock.withLock { $0 }
            guard !muted, let channelData = buffer.floatChannelData else { return }
            let srcRate = buffer.format.sampleRate
            guard srcRate > 0 else { return }
            let frames = Int(buffer.frameLength)
            let channel = channelData[0]
            for i in 0..<frames {
                self.sum += Double(channel[i])
                self.sampleCount += 1
                self.phase += 16_000.0
                if self.phase < srcRate { continue }
                self.phase -= srcRate
                let avg = max(-1.0, min(1.0, self.sum / Double(self.sampleCount)))
                self.outSamples[self.outIndex] = Int16(avg < 0 ? avg * 32768.0 : avg * 32767.0)
                self.outIndex += 1
                self.sum = 0
                self.sampleCount = 0
                if self.outIndex == self.outSamples.count {
                    var data = Data(capacity: self.outSamples.count * 2)
                    for s in self.outSamples {
                        var le = s.littleEndian
                        withUnsafeBytes(of: &le) { data.append(contentsOf: $0) }
                    }
                    self.writer.send(.micPcm, payload: data)
                    self.outIndex = 0
                }
            }
        }

        eng.prepare()
        try eng.start()
        self.engine = eng
    }

    func start(headphones: Bool) throws {
        self.headphones = headphones
        var aecActive = false
        if !headphones {
            do {
                try buildAndStart(voiceProcessing: true)
                aecActive = true
            } catch {
                // Some USB/Bluetooth headsets reject VoiceProcessingIO (-10875); fall back to clean CoreAudio.
                try buildAndStart(voiceProcessing: false)
            }
        } else {
            try buildAndStart(voiceProcessing: false)
        }
        writer.sendText(.ready, "\(aecActive ? "1" : "0")|\(defaultInputDeviceName())")
    }

    func setHeadphones(_ enabled: Bool) {
        guard enabled != headphones else { return }
        do {
            try start(headphones: enabled)
        } catch {
            writer.sendText(.error, "Audio restart failed: \(error.localizedDescription)")
        }
    }

    func stop() {
        if let eng = engine {
            eng.inputNode.removeTap(onBus: 0)
            eng.stop()
            engine = nil
        }
    }
}

func ensureMicrophoneAccess() -> Bool {
    switch AVCaptureDevice.authorizationStatus(for: .audio) {
    case .authorized:
        return true
    case .notDetermined:
        let sem = DispatchSemaphore(value: 0)
        var granted = false
        AVCaptureDevice.requestAccess(for: .audio) { ok in
            granted = ok
            sem.signal()
        }
        sem.wait()
        return granted
    default:
        return false
    }
}

func readExact(_ count: Int, from fd: Int32) -> Data? {
    if count == 0 { return Data() }
    var data = Data(count: count)
    var offset = 0
    let ok = data.withUnsafeMutableBytes { raw -> Bool in
        guard let base = raw.baseAddress else { return false }
        while offset < count {
            let n = read(fd, base.advanced(by: offset), count - offset)
            if n <= 0 { return false }
            offset += n
        }
        return true
    }
    return ok ? data : nil
}

let writer = FrameWriter()

if !ensureMicrophoneAccess() {
    writer.sendText(.error, "Microphone access denied. Allow your terminal in System Settings -> Privacy & Security -> Microphone.")
    exit(1)
}

let session = AudioSession(writer: writer)
let initialHeadphones = CommandLine.arguments.contains("--headphones")

do {
    try session.start(headphones: initialHeadphones)
} catch {
    writer.sendText(.error, "Could not start macOS audio: \(error.localizedDescription)")
    exit(1)
}

signal(SIGPIPE, SIG_IGN)
let stdinFd = FileHandle.standardInput.fileDescriptor

while let header = readExact(5, from: stdinFd) {
    let typeByte = header[0]
    let length = Int(UInt32(header[1]) | (UInt32(header[2]) << 8) | (UInt32(header[3]) << 16) | (UInt32(header[4]) << 24))
    guard length <= 16 * 1024 * 1024, let payload = readExact(length, from: stdinFd) else {
        break
    }
    guard let type = InType(rawValue: typeByte) else { continue }
    switch type {
    case .audio:
        session.ring.push(pcm16LE: payload)
    case .clear:
        session.ring.clear()
    case .flush:
        session.ring.flush()
    case .mute:
        if let flag = payload.first { session.setMuted(flag != 0) }
    case .headphones:
        if let flag = payload.first { session.setHeadphones(flag != 0) }
    case .stop:
        session.stop()
        exit(0)
    }
}

session.stop()
