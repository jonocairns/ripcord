import SwiftUI

struct VoiceAlertSettingsView: View {
  @ObservedObject var session: Session
  @ObservedObject var notifications: VoiceNotifications
  @Environment(\.dismiss) private var dismiss
  @Environment(\.openURL) private var openURL
  @Environment(\.scenePhase) private var scenePhase

  var body: some View {
    NavigationStack {
      Form {
        if !session.connected {
          Text("Reconnect to change voice alerts.")
        } else if let settings = notifications.settings {
          if !settings.enabled {
            Text("This server hasn’t set up push notifications.")
          } else {
            let channels = session.channels.filter { settings.eligibleChannelIds.contains($0.id) }
            if notifications.permissionDenied {
              Section {
                Button("Open iOS Settings") {
                  if let url = URL(string: UIApplication.openSettingsURLString) { openURL(url) }
                }
                if !settings.channelIds.isEmpty {
                  Button("Turn off all voice alerts", role: .destructive) {
                    Task { await notifications.save([], session: session) }
                  }.disabled(notifications.working)
                }
              } footer: {
                Text("Allow notifications in iOS Settings to get voice alerts.")
              }
            }
            Section {
              if channels.isEmpty {
                Text("There are no voice channels you can join.")
              }
              ForEach(channels) { channel in
                let followed = settings.channelIds.contains(channel.id)
                Button {
                  var selected = settings.channelIds.intersection(settings.eligibleChannelIds)
                  if followed { selected.remove(channel.id) } else { selected.insert(channel.id) }
                  Task { await notifications.save(selected, session: session) }
                } label: {
                  HStack {
                    Text(channel.name).foregroundStyle(.primary)
                    Spacer()
                    Image(systemName: followed ? "checkmark.circle.fill" : "circle")
                      .font(.title3)
                      .foregroundStyle(followed ? RipcordTheme.accent : RipcordTheme.muted)
                      .accessibilityHidden(true)
                  }
                  .contentShape(Rectangle())
                }
                .buttonStyle(.plain)
                .accessibilityValue(followed ? "Alerts on" : "Alerts off")
                .accessibilityIdentifier("voiceAlert-\(channel.id)")
              }
            } header: {
              Text("Voice channels")
            } footer: {
              Text(
                "Get an alert on this device when someone starts a hangout in a selected channel.")
            }
            .disabled(notifications.working || notifications.permissionDenied)
          }
        }
        if notifications.working {
          ProgressView("Checking voice alerts…")
        }
        if let message = notifications.errorMessage {
          Section {
            Text(message)
            Button("Try again") { Task { await notifications.reload(session) } }
              .disabled(notifications.working)
          }
        }
      }
      .navigationTitle("Voice alerts")
      .navigationBarTitleDisplayMode(.inline)
      .toolbar { Button("Done") { dismiss() } }
    }
    .task(id: scenePhase) {
      if scenePhase == .active { await notifications.readAuthorization() }
    }
  }
}
