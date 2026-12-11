import AVFoundation
import UIKit

enum SoundEffect: String, CaseIterable {
  case joinedVoice = "user_join"
  case leftVoice = "user_leave"
  case muted = "mute"
  case unmuted = "unmute"
  case deafened = "deafen"
  case undeafened = "undeafen"
  case message = "message1"
  case disconnected = "disconnect"
  case screenShareStarted = "stream_started"

  var assetURL: URL? { Bundle.main.url(forResource: rawValue, withExtension: "mp3") }
}

@MainActor
final class SoundEffects {
  private var player: AVAudioPlayer?

  func play(_ sound: SoundEffect) {
    guard UIApplication.shared.applicationState == .active, let url = sound.assetURL,
      let next = try? AVAudioPlayer(contentsOf: url)
    else { return }
    // Keep cues out of the WebRTC graph. Let the system use the current audio route.
    next.volume = 0.65
    player?.stop()
    player = next
    next.play()
  }
}
