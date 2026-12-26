//
//  BlendCore.swift
//  NitroPlayer
//
//  Blend: a DJ-style transition between two queued tracks. The app plans it (the recipe) and
//  hands it over once the next track's file is local. The core renders the incoming track's side
//  of the overlap ahead of time, and the audio tap then mixes the outgoing track with it live.
//  The outgoing item is cut where the overlap ends, and the queued next item is replaced by one
//  that starts where the rendered part leaves off (the handoff item).
//

import Accelerate
import AVFoundation
import CoreMedia
import Foundation

private var blendHandoffKey: UInt8 = 0

extension AVPlayerItem {
  /// True for an item that starts partway into its track, where a Blend left off. Its
  /// `streamOffset` is that point; the track's own start plays only as the Blend's rendered part.
  var isBlendHandoff: Bool {
    get { objc_getAssociatedObject(self, &blendHandoffKey) as? Bool ?? false }
    set { objc_setAssociatedObject(self, &blendHandoffKey, newValue, .OBJC_ASSOCIATION_RETAIN_NONATOMIC) }
  }
}

/// Everything here runs on playerQueue.
extension TrackPlayerCore {
  /// Seeks the current item when it is a Blend handoff. A seek before the point the item starts
  /// at plays the whole track from a new item; a seek past it stays in the handoff item. False
  /// when the current item isn't one.
  func seekBlendHandoff(to position: Double) -> Bool {
    guard let player, let item = player.currentItem, item.isBlendHandoff else { return false }
    let target = max(0, position)
    let duration = trackDurationSeconds(of: item)
    if target < item.streamOffset, playWholeTrack(of: item, from: target) {
      // The track carries on in a new item, so nothing reads it as a track change.
      suppressTrackChangeEmit = true
      isManuallySeeked = true
      notifySeek(target, duration)
      showElapsed(target)
      return true
    }
    guard item.status == .readyToPlay else {
      seekWhenReady(item, to: target)
      return true
    }
    isManuallySeeked = true
    let time = CMTime(
      seconds: max(0, target - item.streamOffset), preferredTimescale: CMTimeScale(NSEC_PER_SEC))
    player.seek(to: time, toleranceBefore: .zero, toleranceAfter: .zero) { [weak self] finished in
      guard finished, let self else { return }
      self.playerQueue.async { self.showElapsed(item.trackTimeSeconds) }
    }
    return true
  }

  /// Replaces the current handoff item with one that holds its whole track, `position` seconds in.
  /// False when the track is no longer in any playlist.
  @discardableResult
  func playWholeTrack(of handoff: AVPlayerItem, from position: Double) -> Bool {
    guard let player, let trackId = handoff.trackId, let track = findTrackById(trackId) else { return false }
    let isStream = seeksByTimeOffset(track)
    guard
      let item = isStream
        ? makeStreamItem(for: track, startingAt: position) : createGaplessPlayerItem(for: track)
    else { return false }
    pendingSeekItem = nil
    player.replaceCurrentItem(with: item)
    lastKnownPosition = position
    if position > 0, !isStream { seekWhenReady(item, to: position) }
    if intendedToPlay, !isInterrupted {
      // The new item starts with an empty buffer: wait for it rather than stall at once.
      player.automaticallyWaitsToMinimizeStalling = true
      player.rate = Float(currentPlaybackSpeed)
    }
    return true
  }
}

final class BlendCore {
  static let shared = BlendCore()

  /// The least time a Blend needs between arming and its start, in seconds.
  private static let minLead: Double = 8
  /// Seconds of the incoming track played ahead of the overlap, so the stretch has settled when
  /// the overlap starts.
  private static let preRoll: Double = 1
  /// More than the second or so the tap runs ahead of what is heard, in seconds.
  private static let tapLead: Double = 3
  private static let alignmentWindow: Double = 10
  private static let alignmentMaxLag = 4096

  private init() {}

  // MARK: - Shared with the render thread

  /// Guards `armed` and `tapSampleRate`. The render thread only tries it, and plays the buffer as
  /// it is when another thread holds it.
  private let lock: UnsafeMutablePointer<os_unfair_lock> = {
    let lock = UnsafeMutablePointer<os_unfair_lock>.allocate(capacity: 1)
    lock.initialize(to: os_unfair_lock())
    return lock
  }()
  private var armed: BlendMix?
  /// What the tap runs at, set as it prepares. 0 before that, and for a format that can't be mixed.
  private var tapSampleRate: Double = 0

  // MARK: - Owned by playerQueue

  private(set) var enabled = false
  /// Bumped by every cancel, so a render that was under way doesn't arm.
  private var generation = 0
  /// The armed Blend's two items. Nil when none is armed.
  private var outgoingItem: AVPlayerItem?
  private var handoffItem: AVPlayerItem?

  private let renderQueue = DispatchQueue(label: "com.nitroplayer.blend.render", qos: .utility)

  // MARK: - Switch

  /// Must be called on playerQueue.
  func setEnabled(_ value: Bool) {
    guard value != enabled else { return }
    enabled = value
    if !value { cancel(restoreQueue: true) }
    // The queued items take the tap (or lose it) now, like the equalizer's switch does, so the
    // pipeline stays the same from one item to the next. The playing one keeps what it has:
    // changing the mix of an item that plays rebuilds its pipeline.
    guard let player = TrackPlayerCore.shared.player else { return }
    for item in player.items() where item !== player.currentItem {
      EqualizerCore.shared.applyAudioMix(to: item)
    }
  }

  // MARK: - Following the player (on playerQueue)

  /// The track the armed Blend plays into.
  var nextTrackId: String? { handoffItem?.trackId }

  /// The player moved to another item.
  func currentItemDidChange() {
    guard let outgoing = outgoingItem else { return }
    let core = TrackPlayerCore.shared
    let current = core.player?.currentItem
    if current === outgoing { return }
    guard let handoff = handoffItem, let mix = armed, current === handoff else {
      cancel(restoreQueue: true)
      return
    }
    disarm()
    // The player drops an item that fails for the next one, and a file's length can be an estimate
    // that reads too long. Nothing of the next track was heard then.
    let overlapStart = Double(mix.startFrame) / mix.sampleRate
    if outgoing.status == .failed || core.lastKnownPosition < overlapStart {
      core.playWholeTrack(of: handoff, from: 0)
    }
  }

  /// The queue behind the playing item changed.
  func queueDidChange() {
    guard let outgoing = outgoingItem, let player = TrackPlayerCore.shared.player else { return }
    let items = player.items()
    if items.count >= 2, items[0] === outgoing, items[1] === handoffItem { return }
    cancel(restoreQueue: true)
  }

  /// Drops an armed Blend, or one being rendered. With `restoreQueue`, the handoff item is
  /// replaced by one for the whole track.
  func cancel(restoreQueue: Bool) {
    generation &+= 1
    guard let outgoing = outgoingItem else { return }
    let handoff = handoffItem
    disarm()
    outgoing.forwardPlaybackEndTime = .invalid
    let core = TrackPlayerCore.shared
    guard restoreQueue, let handoff, let player = core.player,
      let index = player.items().firstIndex(where: { $0 === handoff }), index > 0
    else { return }
    let before = player.items()[index - 1]
    player.remove(handoff)
    guard let trackId = handoff.trackId, let track = core.findTrackById(trackId),
      let whole = core.createGaplessPlayerItem(for: track)
    else { return }
    player.insert(whole, after: before)
  }

  private func disarm() {
    setArmed(nil)
    outgoingItem = nil
    handoffItem = nil
  }

  private func setArmed(_ mix: BlendMix?) {
    os_unfair_lock_lock(lock)
    let previous = armed
    armed = mix
    os_unfair_lock_unlock(lock)
    // The render thread may still hold it for the buffer it's on, and must not be the one to free it
    guard let previous else { return }
    DispatchQueue.global(qos: .utility).asyncAfter(deadline: .now() + 1) { withExtendedLifetime(previous) {} }
  }

  // MARK: - Arming

  /// Renders a Blend from the playing track into the next queued one, and resolves whether it is
  /// armed. Must be called on playerQueue.
  func arm(planJson: String, completion: @escaping (Bool) -> Void) {
    cancel(restoreQueue: true)
    let core = TrackPlayerCore.shared
    let sampleRate = currentTapSampleRate()
    guard enabled, sampleRate > 0, core.intendedToPlay, !core.isInterrupted, !core.isCasting,
      core.currentPlaybackSpeed == 1, core.currentRepeatMode != .track,
      let plan = try? JSONDecoder().decode(BlendPlan.self, from: Data(planJson.utf8)), plan.isUsable,
      let player = core.player, let item = player.currentItem, item.trackId == plan.outgoingId,
      item.status == .readyToPlay, item.audioMix != nil, !core.sleepsAtEnd(of: item),
      // The tap hears nothing of a playlist, and a converted stream can end early.
      !IndexedStreamLoader.loads(item),
      let outgoingTrack = core.findTrackById(plan.outgoingId), !core.seeksByTimeOffset(outgoingTrack)
    else {
      completion(false)
      return
    }
    let items = player.items()
    guard items.count >= 2, items[0] === item, items[1].trackId == plan.incomingId,
      plan.fits(outgoingDuration: core.trackDurationSeconds(of: item)),
      plan.recipe.outgoingStartSec - item.trackTimeSeconds >= Self.minLead,
      plan.files.all.allSatisfy({ FileManager.default.fileExists(atPath: Self.localPath($0)) })
    else {
      completion(false)
      return
    }
    let token = generation
    let queued = items[1]
    let itemStart = item.streamOffset
    renderQueue.async {
      let outcome = Result {
        (
          mix: try Self.render(plan: plan, sampleRate: sampleRate, itemStart: itemStart),
          rest: try Self.makeHandoffComposition(
            path: Self.localPath(plan.files.incoming), from: plan.recipe.incomingEndSec)
        )
      }
      core.playerQueue.async {
        switch outcome {
        case .success(let rendered):
          completion(
            self.finishArming(
              plan: plan, mix: rendered.mix, rest: rendered.rest, token: token, item: item, queued: queued))
        case .failure(let error):
          NitroPlayerLogger.note("blend render failed track=\(plan.incomingId) error=\(error)")
          completion(false)
        }
      }
    }
  }

  /// Installs a rendered Blend, if the player is still where it was armed. playerQueue.
  private func finishArming(
    plan: BlendPlan, mix: BlendMix, rest: AVMutableComposition, token: Int, item: AVPlayerItem,
    queued: AVPlayerItem
  ) -> Bool {
    guard token == generation, mix.sampleRate == currentTapSampleRate(),
      let player = TrackPlayerCore.shared.player, player.currentItem === item
    else { return false }
    let items = player.items()
    guard items.count >= 2, items[1] === queued else { return false }
    guard plan.recipe.outgoingStartSec - item.trackTimeSeconds >= 1 else {
      NitroPlayerLogger.note("blend armed too late track=\(plan.outgoingId)")
      return false
    }
    let handoff = AVPlayerItem(asset: rest)
    handoff.trackId = plan.incomingId
    handoff.streamOffset = plan.recipe.incomingEndSec
    handoff.isBlendHandoff = true
    EqualizerCore.shared.applyAudioMix(to: handoff)
    player.remove(queued)
    player.insert(handoff, after: item)
    item.forwardPlaybackEndTime = CMTime(
      value: mix.startFrame + Int64(mix.frames) - mix.itemStartFrame, timescale: CMTimeScale(mix.sampleRate))
    outgoingItem = item
    handoffItem = handoff
    setArmed(mix)
    NitroPlayerLogger.note(
      "blend armed out=\(plan.outgoingId) in=\(plan.incomingId) kind=\(plan.recipe.kind) at=\(Int(plan.recipe.outgoingStartSec))s for=\(Int(plan.recipe.durationSec))s")
    return true
  }

  // MARK: - The tap

  /// Called on the thread that prepares the tap.
  func tapPrepared(_ format: AudioStreamBasicDescription) {
    let isFloat32 =
      format.mFormatID == kAudioFormatLinearPCM && (format.mFormatFlags & kAudioFormatFlagIsFloat) != 0
      && format.mBitsPerChannel == 32
    os_unfair_lock_lock(lock)
    tapSampleRate = isFloat32 && format.mSampleRate >= 8000 ? format.mSampleRate : 0
    os_unfair_lock_unlock(lock)
    TrackPlayerCore.shared.playerQueue.async { self.dropMixAtOtherRate() }
  }

  /// Another output can run the tap at another rate, which the rendered part doesn't fit. At the
  /// outgoing item's end the new rate is the handoff item's, and the Blend plays out.
  private func dropMixAtOtherRate() {
    os_unfair_lock_lock(lock)
    let fits = armed.map { $0.sampleRate == tapSampleRate } ?? true
    os_unfair_lock_unlock(lock)
    guard !fits, let outgoing = outgoingItem else { return }
    let left = outgoing.forwardPlaybackEndTime.seconds - outgoing.currentTime().seconds
    if left > Self.tapLead { cancel(restoreQueue: true) }
  }

  private func currentTapSampleRate() -> Double {
    os_unfair_lock_lock(lock)
    defer { os_unfair_lock_unlock(lock) }
    return tapSampleRate
  }

  /// Mixes the outgoing track with the rendered incoming one, in place, while the overlap plays.
  /// `sourceRange` is where the buffer sits in the item's own time. Returns whether any of the
  /// buffer was in the overlap. Called on the audio render thread: nothing here allocates or waits.
  func process(
    _ buffers: UnsafeMutableAudioBufferListPointer, frames: Int, sourceRange: CMTimeRange
  ) -> Bool {
    guard frames > 0, !buffers.isEmpty, os_unfair_lock_trylock(lock) else { return false }
    defer { os_unfair_lock_unlock(lock) }
    let time = sourceRange.start
    guard let mix = armed, tapSampleRate == mix.sampleRate, time.isNumeric, time.timescale > 0,
      let left = buffers[0].mData?.assumingMemoryBound(to: Float.self)
    else { return false }
    var right: UnsafeMutablePointer<Float>?
    var stride = 1
    if buffers.count >= 2 {
      right = buffers[1].mData?.assumingMemoryBound(to: Float.self)
    } else if buffers[0].mNumberChannels >= 2 {
      right = left + 1
      stride = Int(buffers[0].mNumberChannels)
    }
    return mix.mix(
      left: left, right: right, stride: stride, count: frames,
      sourceFrame: Int64((Double(time.value) * mix.sampleRate / Double(time.timescale)).rounded()))
  }

  // MARK: - Alignment probe

  /// The lag, in frames, at which the stems (vocals + drums) best line up with the original over
  /// a window of the track: positive when the stems come later. `filesJson` is
  /// `{ original, vocals, drums }` local paths.
  func measureAlignment(filesJson: String, completion: @escaping (Result<Double, Error>) -> Void) {
    renderQueue.async {
      do {
        let files = try JSONDecoder().decode(AlignmentFiles.self, from: Data(filesJson.utf8))
        completion(.success(try Self.alignmentLag(files: files)))
      } catch {
        completion(.failure(error))
      }
    }
  }

  private static func alignmentLag(files: AlignmentFiles) throws -> Double {
    let originalPath = localPath(files.original)
    let probe = try AVAudioFile(forReading: URL(fileURLWithPath: originalPath))
    let sampleRate = probe.processingFormat.sampleRate
    let total = Double(probe.length) / sampleRate
    let start = max(0, min(total * 0.4, total - alignmentWindow))
    let frames = Int(alignmentWindow * sampleRate)
    let margin = alignmentMaxLag
    let original = try readWindow(path: originalPath, startSec: start, frames: frames, sampleRate: sampleRate)
    let vocals = try readWindow(
      path: localPath(files.vocals), startSec: start - Double(margin) / sampleRate, frames: frames + 2 * margin,
      sampleRate: sampleRate)
    let drums = try readWindow(
      path: localPath(files.drums), startSec: start - Double(margin) / sampleRate, frames: frames + 2 * margin,
      sampleRate: sampleRate)

    let reference = zip(original.left, original.right).map { ($0 + $1) * 0.5 }
    var stems = [Float](repeating: 0, count: frames + 2 * margin)
    for k in stems.indices {
      stems[k] = (vocals.left[k] + vocals.right[k] + drums.left[k] + drums.right[k]) * 0.5
    }
    var bestLag = 0
    var best = -Float.infinity
    reference.withUnsafeBufferPointer { ref in
      stems.withUnsafeBufferPointer { mixed in
        for lag in -margin...margin {
          var sum: Float = 0
          vDSP_dotpr(ref.baseAddress!, 1, mixed.baseAddress! + (margin + lag), 1, &sum, vDSP_Length(frames))
          if sum > best {
            best = sum
            bestLag = lag
          }
        }
      }
    }
    return Double(bestLag)
  }

  // MARK: - Rendering

  private enum BlendError: Error {
    case format
    case decode
    case render
    case noAudio
    case tooShort
  }

  private typealias Stereo = (left: [Float], right: [Float])

  /// Renders both sides of the overlap, at `sampleRate`, as the tap will play them. `itemStart` is
  /// where the outgoing item starts in its track, in seconds. An array of the overlap takes tens of
  /// megabytes, so no more of them are held at once than have to be.
  private static func render(plan: BlendPlan, sampleRate: Double, itemStart: Double) throws -> BlendMix {
    let recipe = plan.recipe
    let startFrame = Int64((recipe.outgoingStartSec * sampleRate).rounded())
    let frames = Int(Int64((recipe.outgoingEndSec * sampleRate).rounded()) - startFrame)
    guard frames > 0 else { throw BlendError.render }
    let incoming = try renderIncoming(plan: plan, sampleRate: sampleRate, frames: frames)
    return BlendMix(
      sampleRate: sampleRate, startFrame: startFrame,
      itemStartFrame: Int64((itemStart * sampleRate).rounded()),
      outgoing: try renderOutgoing(plan: plan, sampleRate: sampleRate, frames: frames), incoming: incoming)
  }

  /// The outgoing track's gains. The original is what plays, so the stems add their difference to it.
  private static func renderOutgoing(
    plan: BlendPlan, sampleRate: Double, frames: Int
  ) throws -> BlendMix.Outgoing {
    let recipe = plan.recipe
    func gains(_ layer: String) -> [Float] {
      var curve = BlendCurve(recipe.automation[layer])
      return (0..<frames).map { Float(curve.value(at: Double($0) / sampleRate)) }
    }
    var outgoing = BlendMix.Outgoing(
      gain: gains("outgoing.gain"), low: gains("outgoing.low"), rest: gains("outgoing.rest"), stems: nil)
    guard recipe.usesStems else { return outgoing }
    let silence = [Float](repeating: 0, count: frames)
    var stems: Stereo = (left: silence, right: silence)
    for (path, layer) in [
      (plan.files.outgoingVocals, "outgoing.vocals"), (plan.files.outgoingDrums, "outgoing.drums"),
    ] {
      var curve = BlendCurve(recipe.automation[layer])
      try add(stem: path, to: &stems, startSec: recipe.outgoingStartSec, sampleRate: sampleRate) { n in
        Float(curve.value(at: Double(n) / sampleRate)) - outgoing.rest[n]
      }
    }
    outgoing.stems = stems
    return outgoing
  }

  /// The incoming track's side: its layers mixed in source time, stretched, then split into bands
  /// and leveled in the overlap's own time.
  private static func renderIncoming(plan: BlendPlan, sampleRate: Double, frames: Int) throws -> Stereo {
    let recipe = plan.recipe
    let steps = recipe.rateSteps.map { (wall: $0[0], rate: $0[1]) }
    let sourceStart = recipe.incomingStartSec - steps[0].rate * preRoll
    let sourceEnd = recipe.incomingEndSec + 0.5
    let sourceFrames = Int(((sourceEnd - sourceStart) * sampleRate).rounded(.up))
    var layers = try readWindow(
      path: localPath(plan.files.incoming), startSec: sourceStart, frames: sourceFrames, sampleRate: sampleRate)
    if recipe.usesStems {
      var rest = BlendCurve(recipe.automation["incoming.rest"])
      var clock = BlendClock(startSec: recipe.incomingStartSec, steps: steps)
      for m in 0..<sourceFrames {
        let base = Float(rest.value(at: clock.wall(forSource: sourceStart + Double(m) / sampleRate)))
        layers.left[m] *= base
        layers.right[m] *= base
      }
      for (path, layer) in [
        (plan.files.incomingVocals, "incoming.vocals"), (plan.files.incomingDrums, "incoming.drums"),
      ] {
        var curve = BlendCurve(recipe.automation[layer])
        var rest = BlendCurve(recipe.automation["incoming.rest"])
        var clock = BlendClock(startSec: recipe.incomingStartSec, steps: steps)
        try add(stem: path, to: &layers, startSec: sourceStart, sampleRate: sampleRate) { m in
          let wall = clock.wall(forSource: sourceStart + Double(m) / sampleRate)
          return Float(curve.value(at: wall) - rest.value(at: wall))
        }
      }
    }

    var out = try stretch(&layers, steps: steps, sampleRate: sampleRate, frames: frames)

    var gainCurve = BlendCurve(recipe.automation["incoming.gain"])
    var lowCurve = BlendCurve(recipe.automation["incoming.low"])
    let step = BlendMix.lowBandStep(sampleRate: sampleRate)
    let scale = Float(plan.incomingLevelScale)
    var lowLeft = out.left[0]
    var lowRight = out.right[0]
    for n in 0..<frames {
      let t = Double(n) / sampleRate
      let gain = Float(gainCurve.value(at: t)) * scale
      let lowGain = Float(lowCurve.value(at: t)) * scale
      let l = out.left[n]
      let r = out.right[n]
      lowLeft += step * (l - lowLeft)
      lowRight += step * (r - lowRight)
      out.left[n] = (l - lowLeft) * gain + lowLeft * lowGain
      out.right[n] = (r - lowRight) * gain + lowRight * lowGain
    }
    return out
  }

  /// Adds a stem to `layers`, which start at `startSec`, by the weight it has at each frame.
  /// `weight` is asked for the frames in order.
  private static func add(
    stem path: String?, to layers: inout Stereo, startSec: Double, sampleRate: Double, weight: (Int) -> Float
  ) throws {
    guard let path else { return }
    let frames = layers.left.count
    let stem = try readWindow(path: localPath(path), startSec: startSec, frames: frames, sampleRate: sampleRate)
    for n in 0..<frames {
      let share = weight(n)
      layers.left[n] += stem.left[n] * share
      layers.right[n] += stem.right[n] * share
    }
  }

  /// Time-stretches the incoming layer mix, and empties `layers` once it has read them. Takes
  /// `frames` of output that start where the overlap does, which is `preRoll` seconds (plus the
  /// stretch's own delay) into what the stretch produces.
  private static func stretch(
    _ layers: inout Stereo, steps: [(wall: Double, rate: Double)], sampleRate: Double, frames: Int
  ) throws -> Stereo {
    let preFrames = Int((preRoll * sampleRate).rounded())
    if steps.allSatisfy({ $0.rate == 1 }) {
      let overlap = preFrames..<(preFrames + frames)
      guard layers.left.count >= overlap.upperBound else { throw BlendError.render }
      return (left: Array(layers.left[overlap]), right: Array(layers.right[overlap]))
    }

    guard let format = AVAudioFormat(
      commonFormat: .pcmFormatFloat32, sampleRate: sampleRate, channels: 2, interleaved: false)
    else { throw BlendError.format }
    let engine = AVAudioEngine()
    let player = AVAudioPlayerNode()
    let pitch = AVAudioUnitTimePitch()
    engine.attach(player)
    engine.attach(pitch)
    engine.connect(player, to: pitch, format: format)
    engine.connect(pitch, to: engine.mainMixerNode, format: format)
    let maxChunk: AVAudioFrameCount = 4096
    try engine.enableManualRenderingMode(.offline, format: format, maximumFrameCount: maxChunk)
    pitch.rate = Float(steps[0].rate)
    try engine.start()
    defer { engine.stop() }

    let sourceFrames = layers.left.count
    guard let input = AVAudioPCMBuffer(pcmFormat: format, frameCapacity: AVAudioFrameCount(sourceFrames)),
      let inputData = input.floatChannelData,
      let output = AVAudioPCMBuffer(pcmFormat: engine.manualRenderingFormat, frameCapacity: maxChunk)
    else { throw BlendError.format }
    layers.left.withUnsafeBufferPointer { inputData[0].update(from: $0.baseAddress!, count: sourceFrames) }
    layers.right.withUnsafeBufferPointer { inputData[1].update(from: $0.baseAddress!, count: sourceFrames) }
    layers = (left: [], right: [])
    input.frameLength = AVAudioFrameCount(sourceFrames)
    player.scheduleBuffer(input, completionHandler: nil)
    player.play()

    // What the stretch adds before the first sample comes out, on top of the pre-roll.
    let delayFrames = Int((pitch.auAudioUnit.latency * sampleRate).rounded())
    let drop = preFrames + delayFrames
    let total = drop + frames
    // Each step's rate takes over where its wall time falls in the output.
    let boundaries = steps.map { Int(((preRoll + $0.wall) * sampleRate).rounded()) }
    var outLeft = [Float](repeating: 0, count: frames)
    var outRight = [Float](repeating: 0, count: frames)
    var produced = 0
    var step = 0
    var retries = 0
    guard let rendered = output.floatChannelData else { throw BlendError.format }
    while produced < total {
      while step + 1 < steps.count && produced >= boundaries[step + 1] {
        step += 1
        pitch.rate = Float(steps[step].rate)
      }
      var chunk = min(Int(maxChunk), total - produced)
      if step + 1 < steps.count { chunk = min(chunk, max(1, boundaries[step + 1] - produced)) }
      switch try engine.renderOffline(AVAudioFrameCount(chunk), to: output) {
      case .success, .insufficientDataFromInputNode:
        // Past the end of the input what comes out is silence, and the arrays already hold that.
        let got = min(Int(output.frameLength), chunk)
        for k in 0..<got where produced + k >= drop {
          outLeft[produced + k - drop] = rendered[0][k]
          outRight[produced + k - drop] = rendered[1][k]
        }
        produced += chunk
        retries = 0
      case .cannotDoInCurrentContext:
        retries += 1
        if retries > 100 { throw BlendError.render }
      case .error:
        throw BlendError.render
      @unknown default:
        throw BlendError.render
      }
    }
    return (left: outLeft, right: outRight)
  }

  /// The audio of `path` from `startSec`, as `frames` frames of stereo at `sampleRate`.
  /// Before the file's start and past its end it is silence.
  private static func readWindow(
    path: String, startSec: Double, frames: Int, sampleRate: Double
  ) throws -> Stereo {
    var left = [Float](repeating: 0, count: frames)
    var right = [Float](repeating: 0, count: frames)
    let lead = max(0, Int((-startSec * sampleRate).rounded()))
    var filled = min(lead, frames)
    guard filled < frames else { return (left, right) }

    let file = try AVAudioFile(forReading: URL(fileURLWithPath: path))
    let inFormat = file.processingFormat
    guard let outFormat = AVAudioFormat(
      commonFormat: .pcmFormatFloat32, sampleRate: sampleRate, channels: 2, interleaved: false),
      let converter = AVAudioConverter(from: inFormat, to: outFormat)
    else { throw BlendError.format }
    let position = AVAudioFramePosition((max(0, startSec) * inFormat.sampleRate).rounded())
    guard position < file.length else { return (left, right) }
    file.framePosition = position

    let chunk: AVAudioFrameCount = 16384
    guard let inBuffer = AVAudioPCMBuffer(pcmFormat: inFormat, frameCapacity: chunk),
      let outBuffer = AVAudioPCMBuffer(pcmFormat: outFormat, frameCapacity: chunk)
    else { throw BlendError.format }
    var inputDone = false
    while filled < frames {
      outBuffer.frameLength = 0
      var error: NSError?
      let status = converter.convert(to: outBuffer, error: &error) { _, inputStatus in
        if inputDone {
          inputStatus.pointee = .endOfStream
          return nil
        }
        do { try file.read(into: inBuffer, frameCount: chunk) } catch { inBuffer.frameLength = 0 }
        if inBuffer.frameLength == 0 {
          inputDone = true
          inputStatus.pointee = .endOfStream
          return nil
        }
        inputStatus.pointee = .haveData
        return inBuffer
      }
      if status == .error { throw error ?? BlendError.decode }
      let got = Int(outBuffer.frameLength)
      if got > 0, let data = outBuffer.floatChannelData {
        let take = min(got, frames - filled)
        for k in 0..<take {
          left[filled + k] = data[0][k]
          right[filled + k] = data[1][k]
        }
        filled += take
      }
      if got == 0 && (inputDone || status != .haveData) { break }
    }
    return (left, right)
  }

  /// A composition of the track from `startSec` on: the item that plays where a Blend leaves off.
  private static func makeHandoffComposition(path: String, from startSec: Double) throws -> AVMutableComposition {
    let asset = AVURLAsset(
      url: URL(fileURLWithPath: path), options: [AVURLAssetPreferPreciseDurationAndTimingKey: true])
    guard let source = asset.tracks(withMediaType: .audio).first else { throw BlendError.noAudio }
    let start = CMTime(seconds: startSec, preferredTimescale: 48000)
    let remaining = CMTimeSubtract(asset.duration, start)
    guard remaining.isNumeric, remaining.seconds > 1 else { throw BlendError.tooShort }
    let composition = AVMutableComposition()
    // Track 1 is what the tap's audio mix names when it can't read the tracks.
    guard let track = composition.addMutableTrack(withMediaType: .audio, preferredTrackID: 1) else {
      throw BlendError.noAudio
    }
    try track.insertTimeRange(CMTimeRange(start: start, duration: remaining), of: source, at: .zero)
    return composition
  }

  private static func localPath(_ value: String) -> String {
    guard value.hasPrefix("file://") else { return value }
    return URL(string: value)?.path ?? String(value.dropFirst("file://".count))
  }

  private struct AlignmentFiles: Decodable {
    let original: String
    let vocals: String
    let drums: String
  }
}
