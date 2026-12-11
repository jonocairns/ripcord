import SwiftUI

@main
struct RipcordApp: App {
  @UIApplicationDelegateAdaptor(VoiceNotifications.self) private var notifications
  @Environment(\.scenePhase) private var scenePhase
  @StateObject private var session = Session(signInStore: SignInStore())

  var body: some Scene {
    WindowGroup {
      ContentView(session: session, voice: session.voice, notifications: notifications)
        .tint(RipcordTheme.accent)
        .onChange(of: scenePhase, initial: true) { _, phase in
          session.setAppActive(phase == .active)
        }
        .task {
          if session.canRestoreSignIn { await session.signIn() }
        }
    }
  }
}
