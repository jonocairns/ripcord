import SwiftUI

@main
struct RipcordApp: App {
  @UIApplicationDelegateAdaptor(VoiceNotifications.self) private var notifications
  @StateObject private var session = Session()

  var body: some Scene {
    WindowGroup {
      ContentView(session: session, voice: session.voice, notifications: notifications)
        .tint(RipcordTheme.accent)
    }
  }
}
