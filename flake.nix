{
  description = "HQChat: the server package, the NixOS hosts that run it, and the development toolchain";

  inputs.nixpkgs.url = "github:NixOS/nixpkgs/nixos-26.05";
  # Rust with the Apple targets' standard libraries, for the core's Apple
  # build (`nix develop .#apple`); nixpkgs' rustc carries the host's only.
  inputs.rust-overlay = {
    url = "github:oxalica/rust-overlay";
    inputs.nixpkgs.follows = "nixpkgs";
  };

  outputs =
    {
      self,
      nixpkgs,
      rust-overlay,
    }:
    let
      inherit (nixpkgs) lib;
      hostSystem = "x86_64-linux";
      devSystems = [
        "x86_64-linux"
        "aarch64-darwin"
      ];

      overlay = final: _prev: {
        hqc = final.callPackage ./native/hqc/package.nix { };
        hqchat-node = final.callPackage ./core/hqchat-node/package.nix { };
        hqcat-server = final.callPackage ./infra/nixos/pkgs/hqcat-server.nix {
          version = self.rev or self.dirtyRev or "dev";
        };
        hqcat-bot = final.callPackage ./infra/nixos/pkgs/hqcat-bot.nix {
          version = self.rev or self.dirtyRev or "dev";
        };
      };
      pkgs = import nixpkgs {
        system = hostSystem;
        overlays = [ overlay ];
      };

      environments = map (lib.removeSuffix ".json") (
        lib.filter (lib.hasSuffix ".json") (lib.attrNames (builtins.readDir ./infra/environments))
      );
      roles = [
        "app"
        "mqtt"
        "sim"
      ];

      mkSystem =
        env: role:
        lib.nixosSystem {
          system = hostSystem;
          modules = [
            { nixpkgs.overlays = [ overlay ]; }
            ./infra/nixos/modules
            ./infra/nixos/admin.nix
            {
              hqcat.environment = lib.importJSON ./infra/environments/${env}.json;
              hqcat.role = role;
              networking.hostName = "hqchat-${env}-${role}";
              system.stateVersion = "26.05";
            }
          ]
          ++ lib.optional (role == "base") ./infra/nixos/modules/image.nix;
        };

      systems = lib.listToAttrs (
        lib.concatMap (
          env:
          map (role: {
            name = "${env}-${role}";
            value = mkSystem env role;
          }) ([ "base" ] ++ roles)
        ) environments
      );

      devShellFor =
        system:
        let
          p = import nixpkgs {
            inherit system;
            config.allowUnfreePredicate = pkg: lib.getName pkg == "terraform";
          };
        in
        p.mkShellNoCC (
          {
            # The prepared HQC tree that core/hqc-sys compiles: the same bytes as
            # the Nix library and the Apple builds.
            HQC_SOURCE = (p.callPackage ./native/hqc/package.nix { }).source;
            # The safety engine's classifier, which core/hqchat-safety's tests load.
            HQCHAT_SAFETY_MODEL = "${
              p.callPackage ./native/safety-model/package.nix { }
            }/nsfw-mobilenet-v2-224.tflite";
            packages =
              with p;
              [
                rustc
                cargo
                clippy
                rustfmt
                cargo-deny
              ]
              # cc for core/hqc-sys; macOS uses the Xcode toolchain already on PATH.
              ++ lib.optional stdenv.hostPlatform.isLinux gcc
              ++ [
                nodejs_22
                (callPackage ./infra/nixos/pkgs/terraform-bin.nix { })
                tflint
                shellcheck
                shfmt
                actionlint
                biome
                nixfmt
                statix
                deadnix
                jq
                age
                awscli2
                gitleaks
              ]
              # core/hqchat-vault-desktop on Linux: tpm2-tss to link, swtpm to
              # test against a software TPM.
              ++ lib.optionals stdenv.hostPlatform.isLinux [
                pkg-config
                swtpm
              ];
          }
          // lib.optionalAttrs p.stdenv.hostPlatform.isLinux {
            PKG_CONFIG_PATH = "${p.tpm2-tss.dev}/lib/pkgconfig";
            # The ESAPI and the TCTI modules tpm2-tss loads at run time.
            LD_LIBRARY_PATH = "${p.tpm2-tss}/lib";
          }
        );
      # The iOS media sandbox (core/hqchat-media-wasm-host): the media worker
      # built for wasm32-wasip1 and translated to C by wasm2c (wabt). The
      # Apple shell has the same; CI tests the sandbox on Linux from here.
      wasmShellFor =
        system:
        let
          p = import nixpkgs {
            inherit system;
            overlays = [ rust-overlay.overlays.default ];
          };
        in
        p.mkShellNoCC {
          packages = [
            (p.rust-bin.stable."1.95.0".minimal.override {
              targets = [ "wasm32-wasip1" ];
            })
            p.wabt
          ]
          # cc for the translated worker; macOS uses the Xcode toolchain.
          ++ lib.optional p.stdenv.hostPlatform.isLinux p.gcc;
        };
      # The core for Android and the Kotlin app (apps/kotlin, core/kotlin):
      # core/hqchat-ffi/build-android.sh, then Gradle. Same Rust release as the
      # Apple shell, plus the two Android targets; a JDK, Gradle, and an Android
      # SDK with the NDK the core is linked by and an arm64 emulator image.
      # Google's SDK license is accepted here (approved 2026-12-10).
      androidShellFor =
        system:
        let
          p = import nixpkgs {
            inherit system;
            overlays = [ rust-overlay.overlays.default ];
            config.android_sdk.accept_license = true;
            config.allowUnfreePredicate =
              pkg:
              lib.hasPrefix "android" (lib.getName pkg)
              || lib.hasPrefix "system-image" (lib.getName pkg)
              || lib.elem (lib.getName pkg) [
                "build-tools"
                "cmake"
                "cmdline-tools"
                "emulator"
                "ndk"
                "platform-tools"
                "platforms"
                "tools"
              ];
          };
          sdk =
            (p.androidenv.composeAndroidPackages {
              platformVersions = [ "36" ];
              buildToolsVersions = [
                "35.0.0"
                "36.0.0"
              ];
              includeNDK = true;
              ndkVersions = [ "28.2.13676358" ];
              includeEmulator = true;
              includeSystemImages = true;
              systemImageTypes = [ "google_apis" ];
              abiVersions = [ (if p.stdenv.hostPlatform.isAarch64 then "arm64-v8a" else "x86_64") ];
              platformToolsVersion = "37.0.0";
            }).androidsdk;
          home = "${sdk}/libexec/android-sdk";
        in
        p.mkShellNoCC (
          {
            HQC_SOURCE = (p.callPackage ./native/hqc/package.nix { }).source;
            ANDROID_HOME = home;
            ANDROID_SDK_ROOT = home;
            # The safety engine's classifier, which the app ships as an asset.
            HQCHAT_SAFETY_MODEL = "${
              p.callPackage ./native/safety-model/package.nix { }
            }/nsfw-mobilenet-v2-224.tflite";
            ANDROID_NDK_HOME = "${home}/ndk/28.2.13676358";
            JAVA_HOME = p.jdk17.home;
            # Gradle fetches aapt2 from Google's Maven for the host; on Linux that
            # binary cannot run under Nix, so the SDK's own is used everywhere.
            GRADLE_OPTS = "-Dorg.gradle.project.android.aapt2FromMavenOverride=${home}/build-tools/36.0.0/aapt2";
            packages = [
              (p.rust-bin.stable."1.95.0".minimal.override {
                extensions = [ "clippy" ];
                targets = [
                  "aarch64-linux-android"
                  "x86_64-linux-android"
                ];
              })
              p.cargo-ndk
              p.jq
              p.jdk17
              p.gradle
              sdk
            ]
            # The desktop core (core/hqchat-desktop) links tpm2-tss on Linux.
            ++ lib.optional p.stdenv.hostPlatform.isLinux p.pkg-config;
          }
          // lib.optionalAttrs p.stdenv.hostPlatform.isLinux {
            PKG_CONFIG_PATH = "${p.tpm2-tss.dev}/lib/pkgconfig";
            LD_LIBRARY_PATH = "${p.tpm2-tss}/lib";
          }
        );
    in
    {
      nixosConfigurations = systems;

      overlays.default = overlay;

      packages =
        lib.genAttrs devSystems (
          system:
          let
            sp = nixpkgs.legacyPackages.${system};
            hqc = sp.callPackage ./native/hqc/package.nix { };
          in
          {
            inherit hqc;
            hqchat-node = sp.callPackage ./core/hqchat-node/package.nix { inherit hqc; };
          }
        )
        // {
          ${hostSystem} = {
            inherit (pkgs)
              hqc
              hqchat-node
              hqcat-server
              hqcat-bot
              ;
            # Deploy's Terraform, pinned by hash (infra/nixos/pkgs/terraform-bin.nix).
            terraform =
              (import nixpkgs {
                system = hostSystem;
                config.allowUnfreePredicate = pkg: lib.getName pkg == "terraform";
              }).callPackage
                ./infra/nixos/pkgs/terraform-bin.nix
                { };
          }
          // lib.listToAttrs (
            lib.concatMap (
              env:
              [
                {
                  name = "image-${env}";
                  value = systems."${env}-base".config.system.build.digitalOceanImage;
                }
              ]
              ++ map (role: {
                name = "toplevel-${env}-${role}";
                value = systems."${env}-${role}".config.system.build.toplevel;
              }) roles
            ) environments
          );
        };

      checks.${hostSystem} = {
        stack = pkgs.testers.runNixOSTest ./infra/nixos/tests/stack.nix;
        logs = import ./infra/nixos/tests/logs.nix { inherit pkgs; };
      };

      devShells =
        lib.genAttrs devSystems (system: {
          default = devShellFor system;
          android = androidShellFor system;
          wasm = wasmShellFor system;
        })
        // {
          # The core for iOS and macOS: core/hqchat-ffi/build-apple.sh. Same Rust
          # release as the default shell, plus the Apple targets.
          aarch64-darwin = {
            default = devShellFor "aarch64-darwin";
            android = androidShellFor "aarch64-darwin";
            wasm = wasmShellFor "aarch64-darwin";
            apple =
              let
                p = import nixpkgs {
                  system = "aarch64-darwin";
                  overlays = [ rust-overlay.overlays.default ];
                };
              in
              p.mkShellNoCC {
                HQC_SOURCE = (p.callPackage ./native/hqc/package.nix { }).source;
                # The safety engine's classifier, which build-apple.sh installs
                # beside the bindings for the app to ship.
                HQCHAT_SAFETY_MODEL = "${
                  p.callPackage ./native/safety-model/package.nix { }
                }/nsfw-mobilenet-v2-224.tflite";
                packages = [
                  (p.rust-bin.stable."1.95.0".minimal.override {
                    extensions = [ "clippy" ];
                    targets = [
                      "aarch64-apple-darwin"
                      "aarch64-apple-ios"
                      "aarch64-apple-ios-sim"
                      "x86_64-apple-ios"
                      # The media decoders, built as WebAssembly and turned into
                      # C by wasm2c: iOS runs them sandboxed in the app's process.
                      "wasm32-wasip1"
                    ];
                  })
                  p.wabt
                ];
              };
          };
        };

      formatter = lib.genAttrs devSystems (system: nixpkgs.legacyPackages.${system}.nixfmt);
    };
}
