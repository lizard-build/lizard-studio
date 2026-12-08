// swift-tools-version:5.10
// Lizard Studio for Mac: cloud chats in the user's Lizard Studio sandbox, with tools that
// act on this Mac and its Chrome. StudioCore (protocol, chat model, Lizard API) is plain
// Foundation and builds on Linux too; the app target needs macOS.
import PackageDescription

var targets: [Target] = [
    .target(name: "StudioCore", path: "Sources/StudioCore"),
    .testTarget(name: "StudioCoreTests", dependencies: ["StudioCore"], path: "Tests/StudioCoreTests"),
]
var products: [Product] = [.library(name: "StudioCore", targets: ["StudioCore"])]

#if os(macOS)
targets.append(.executableTarget(name: "LizardStudio", dependencies: ["StudioCore"], path: "Sources/LizardStudio"))
products.append(.executable(name: "LizardStudio", targets: ["LizardStudio"]))
#endif

let package = Package(
    name: "LizardStudioMac",
    platforms: [.macOS(.v14)],
    products: products,
    targets: targets,
    swiftLanguageVersions: [.v5]
)
