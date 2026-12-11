import SwiftUI
import UserNotifications

@MainActor
final class VoiceNotifications: NSObject, UIApplicationDelegate, UNUserNotificationCenterDelegate,
  ObservableObject
{
  struct Destination: Equatable {
    let serverID: String
    let userID: Int
    let channelID: Int
  }

  struct Settings: Decodable {
    let enabled: Bool
    let eligibleChannelIds: Set<Int>
    var channelIds: Set<Int>
  }

  @Published var destination: Destination?
  @Published private(set) var settings: Settings?
  @Published private(set) var working = false
  @Published private(set) var permissionDenied = false
  @Published private(set) var errorMessage: String?
  private var operation = UUID()
  private weak var session: Session?
  private var registration: CheckedContinuation<String, Error>?
  private let deviceID: String = {
    let key = "voiceAlertInstallation"
    if let saved = UserDefaults.standard.string(forKey: key) { return saved }
    let generated = UUID().uuidString.lowercased()
    UserDefaults.standard.set(generated, forKey: key)
    return generated
  }()

  func application(
    _ application: UIApplication,
    didFinishLaunchingWithOptions launchOptions: [UIApplication.LaunchOptionsKey: Any]? = nil
  ) -> Bool {
    UNUserNotificationCenter.current().delegate = self
    return true
  }

  func application(
    _ application: UIApplication, didRegisterForRemoteNotificationsWithDeviceToken deviceToken: Data
  ) {
    registration?.resume(returning: deviceToken.map { String(format: "%02x", $0) }.joined())
    registration = nil
  }

  func application(
    _ application: UIApplication, didFailToRegisterForRemoteNotificationsWithError error: Error
  ) {
    failRegistration()
  }

  func userNotificationCenter(
    _ center: UNUserNotificationCenter, willPresent notification: UNNotification
  ) async -> UNNotificationPresentationOptions {
    let payload = notification.request.content.userInfo
    guard let session, session.connected,
      payload["kind"] as? String == "voice-activity",
      let serverID = payload["serverId"] as? String, serverID == session.serverID,
      payload["userId"] as? Int == session.ownUserId
    else { return [] }
    return [.banner, .sound]
  }

  func userNotificationCenter(
    _ center: UNUserNotificationCenter, didReceive response: UNNotificationResponse
  ) async {
    let payload = response.notification.request.content.userInfo
    if response.actionIdentifier == UNNotificationDefaultActionIdentifier,
      payload["kind"] as? String == "voice-activity",
      let serverID = payload["serverId"] as? String,
      let userID = payload["userId"] as? Int,
      let channelID = payload["channelId"] as? Int
    {
      destination = Destination(serverID: serverID, userID: userID, channelID: channelID)
    }
  }

  func readSettings(_ session: Session) async throws -> Settings {
    try await session.rpc.call("voiceAlerts.get", .object(["deviceId": .string(deviceID)]))
      .decode(Settings.self)
  }

  func reload(_ session: Session) async {
    self.session = session
    operation = UUID()
    let current = operation
    settings = nil
    errorMessage = nil
    working = session.connected
    guard let connectionID = session.connectionID else { return }
    defer { if operation == current { working = false } }
    do {
      _ = try await session.rpc.call(
        "voiceAlerts.claim", .object(["deviceId": .string(deviceID)]), mutation: true)
      let loaded = try await readSettings(session)
      guard operation == current, session.connectionID == connectionID, !Task.isCancelled else {
        return
      }
      settings = loaded
      let selected = loaded.channelIds.intersection(loaded.eligibleChannelIds)
      let authorization = await readAuthorization()
      // Renew an opted-in installation after token rotation or a new sign-in. Never prompt here.
      if !selected.isEmpty, authorization == .authorized || authorization == .provisional {
        let token = try await register()
        try await session.setVoiceAlerts(
          deviceID: deviceID, channelIDs: selected, deviceToken: token, connectionID: connectionID)
      }
    } catch {
      if operation == current, session.connectionID == connectionID, !Task.isCancelled {
        errorMessage =
          settings == nil
          ? "Couldn’t load voice alerts. Try again or check that the server supports them."
          : error.localizedDescription
      }
    }
  }

  func save(_ selected: Set<Int>, session: Session) async {
    guard !working, let connectionID = session.connectionID else { return }
    working = true
    errorMessage = nil
    let current = operation
    defer { if operation == current { working = false } }
    do {
      var token: String?
      if !selected.isEmpty {
        let center = UNUserNotificationCenter.current()
        var authorization = await readAuthorization()
        if authorization == .notDetermined {
          _ = try await center.requestAuthorization(options: [.alert, .sound])
          authorization = await readAuthorization()
        }
        guard authorization == .authorized || authorization == .provisional else { return }
        token = try await register()
      }
      try await session.setVoiceAlerts(
        deviceID: deviceID, channelIDs: selected, deviceToken: token, connectionID: connectionID)
      settings?.channelIds = selected
    } catch {
      if operation == current, session.connectionID == connectionID {
        errorMessage = error.localizedDescription
      }
    }
  }

  @discardableResult
  func readAuthorization() async -> UNAuthorizationStatus {
    let status = await UNUserNotificationCenter.current().notificationSettings().authorizationStatus
    permissionDenied = status == .denied
    return status
  }

  private func register() async throws -> String {
    try Task.checkCancellation()
    guard registration == nil else {
      throw RipcordError.message("Registration is still in progress. Try again.")
    }
    let timeout = Task {
      try await Task.sleep(for: .seconds(8))
      failRegistration()
    }
    defer { timeout.cancel() }
    return try await withCheckedThrowingContinuation { continuation in
      registration = continuation
      UIApplication.shared.registerForRemoteNotifications()
    }
  }

  private func failRegistration() {
    registration?.resume(
      throwing: RipcordError.message(
        "Couldn’t register this device for notifications. Try again on a signed iPhone build."))
    registration = nil
  }
}
