// The safety engine's classifier, shipped in this package's bundle: installed
// in Safety/ by core/hqchat-ffi/build-apple.sh from the file nix fetches by
// hash. `SafetyEngine` refuses any other bytes.

import Foundation

public enum SafetyModel {
    #if SWIFT_PACKAGE
    private static let bundle = Bundle.module
    #else
    // Compiled outside the package (apps/apple/tests): no resources of its own.
    private static let bundle = Bundle.main
    #endif

    /// The classifier's bytes, for `SafetyEngine(model:)`.
    public static func bytes() throws -> Data {
        guard let url = bundle.url(forResource: "nsfw-mobilenet-v2-224", withExtension: "tflite",
                                   subdirectory: "Safety")
        else { throw SafetyError.WrongModel }
        return try Data(contentsOf: url)
    }
}
