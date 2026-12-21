# The safety engine's classifier: GantMan/nsfw_model 1.2.0, MobileNetV2 at
# 224 × 224 (MIT, LICENSE.md in that repository), as its own TFLite export.
# Fetched by hash and never committed; core/hqchat-safety refuses any file
# but this one (MODEL_SHA256 there is the SHA-256 of the file installed here).
# The five classes, in output order: drawings, hentai, neutral, porn, sexy.
{
  stdenvNoCC,
  fetchurl,
  unzip,
}:
stdenvNoCC.mkDerivation {
  pname = "hqchat-safety-model";
  version = "1.2.0";
  src = fetchurl {
    url = "https://github.com/GantMan/nsfw_model/releases/download/1.2.0/mobilenet_v2_140_224.1.zip";
    hash = "sha256-IsCJJpWSljnBbqMCmWuPZN+cUuemwdh0wd4QR7/hCfc=";
  };
  nativeBuildInputs = [ unzip ];
  unpackPhase = ''
    unzip -q $src mobilenet_v2_140_224/saved_model.tflite mobilenet_v2_140_224/class_labels.txt
  '';
  installPhase = ''
    install -Dm444 mobilenet_v2_140_224/saved_model.tflite $out/nsfw-mobilenet-v2-224.tflite
    install -Dm444 mobilenet_v2_140_224/class_labels.txt $out/class_labels.txt
  '';
}
