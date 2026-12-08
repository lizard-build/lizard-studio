import SwiftUI
import StudioCore

struct SignInView: View {
    @EnvironmentObject var model: AppModel
    @State private var useKey = false
    @State private var key = ""

    var body: some View {
        VStack(spacing: 18) {
            Image(systemName: "bolt.horizontal.circle.fill").font(.system(size: 56)).foregroundStyle(.tint)
            Text("Lizard Studio").font(.system(size: 30, weight: .bold))
            Text("Claude Code in your Lizard cloud, with hands on this Mac and its Chrome.\nYour chats keep running while the laptop sleeps.")
                .multilineTextAlignment(.center).foregroundStyle(.secondary)

            if model.signingIn {
                ProgressView("Waiting for the browser…").padding(.top, 8)
            } else if useKey {
                VStack(spacing: 8) {
                    SecureField("Lizard API key", text: $key).textFieldStyle(.roundedBorder).frame(width: 340)
                        .onSubmit { model.signIn(apiKey: key) }
                    HStack {
                        Button("Back") { useKey = false }
                        Button("Sign In") { model.signIn(apiKey: key) }.keyboardShortcut(.defaultAction).disabled(key.isEmpty)
                    }
                    Link("Make a key on lizard.build", destination: URL(string: "https://lizard.build/settings/account-api-keys")!).font(.caption)
                }
            } else {
                Button { model.signInWithLizard() } label: {
                    Text("Sign In with Lizard").frame(width: 240)
                }
                .controlSize(.large).buttonStyle(.borderedProminent).keyboardShortcut(.defaultAction)
                Button("Use an API key instead") { useKey = true }.buttonStyle(.link)
            }
            if let error = model.signInError {
                Text(error).foregroundStyle(.red).font(.callout).multilineTextAlignment(.center).frame(maxWidth: 420)
            }
            Text("It uses the same cloud as the Lizard Studio Chrome extension: one sandbox, your chats and Claude sign-in.")
                .font(.caption).foregroundStyle(.tertiary).multilineTextAlignment(.center).frame(maxWidth: 420).padding(.top, 12)
        }
        .padding(40)
        .frame(maxWidth: .infinity, maxHeight: .infinity)
    }
}
