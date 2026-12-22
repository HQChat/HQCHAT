//! The sandbox end to end: the real worker on Linux, and stand-in workers
//! that hang, crash, lie or flood, to show the app refuses each one.

use std::path::PathBuf;

use hqchat_media_sandbox::{Limits, Sandbox, SandboxError};

fn worker() -> PathBuf {
    PathBuf::from(env!("CARGO_BIN_EXE_hqchat-media-worker"))
}

#[cfg(not(target_os = "linux"))]
#[test]
fn other_platforms_refuse_to_run_media() {
    let sandbox = Sandbox::new(worker(), Limits::default());
    assert!(matches!(
        sandbox.self_test(),
        Err(SandboxError::Unsupported)
    ));
}

#[cfg(target_os = "linux")]
mod linux {
    use std::fs;
    use std::os::unix::fs::PermissionsExt;
    use std::os::unix::process::ExitStatusExt;
    use std::process::Command;
    use std::sync::{Mutex, MutexGuard};

    use hqchat_media_sandbox::Job;
    use hqchat_media_sandbox::frame::{Confinement, FrameError, Output, Response};
    use hqchat_media_sandbox::validate::ValidationError;

    use super::*;

    #[test]
    fn the_real_worker_passes_the_self_test() {
        let _serial = serial();
        let sandbox = Sandbox::new(worker(), Limits::default());
        sandbox.self_test().unwrap();
        let out = sandbox.run(Job::SelfTest, &[7; 100_000]).unwrap();
        assert_eq!(out, Output::Bytes(vec![7; 100_000]));
    }

    #[test]
    fn the_real_worker_decodes_a_jpeg_under_confinement() {
        let _serial = serial();
        let jpeg = include_bytes!("fixtures/progressive.jpg");
        let sandbox = Sandbox::new(worker(), Limits::default());
        match sandbox.run(Job::DecodeJpeg, jpeg).unwrap() {
            Output::Image {
                width,
                height,
                pixels,
            } => assert_eq!((width, height, pixels.len()), (64, 48, 64 * 48 * 4)),
            other => panic!("{other:?}"),
        }
        let small = Limits {
            max_width: 32,
            ..Limits::default()
        };
        let err = Sandbox::new(worker(), small)
            .run(Job::DecodeJpeg, jpeg)
            .unwrap_err();
        assert!(
            matches!(
                err,
                SandboxError::Refused(hqchat_media_sandbox::JobError::TooLarge)
            ),
            "{err:?}"
        );
    }

    #[test]
    fn the_real_worker_encodes_a_jpeg_under_confinement() {
        let _serial = serial();
        let (w, h) = (2500u32, 100u32);
        let rgba: Vec<u8> = (0..w * h)
            .flat_map(|i| [(i % 251) as u8, 64, 200, 255])
            .collect();
        let input = hqchat_media_sandbox::encode::input(w, h, &rgba).unwrap();
        let sandbox = Sandbox::new(worker(), Limits::default());
        match sandbox.run(Job::EncodeJpeg, &input).unwrap() {
            Output::Bytes(jpeg) => {
                assert_eq!(
                    hqchat_media_sandbox::encode::check_encoded(&jpeg, 2048, 82),
                    Ok(())
                );
            }
            other => panic!("{other:?}"),
        }
    }

    #[test]
    fn the_real_worker_checks_a_whole_video_under_confinement() {
        use hqchat_media_sandbox::sparse::whole;
        use hqchat_media_sandbox::video::VideoInfo;
        let _serial = serial();
        let sandbox = Sandbox::new(worker(), Limits::video());
        let clip = whole(include_bytes!("fixtures/h264.mp4"));
        let Output::Bytes(info) = sandbox.run(Job::CheckVideo, &clip).unwrap() else {
            panic!("not checked")
        };
        let info = VideoInfo::from_bytes(&info).unwrap();
        assert_eq!((info.width, info.height, info.frames), (96, 64, 10));
        assert_eq!((info.audio_rate, info.audio_channels), (48_000, 1));
        let text = whole(include_bytes!("fixtures/h264-text-track.mp4"));
        assert!(sandbox.run(Job::CheckVideo, &text).is_err());
    }

    #[test]
    fn the_real_worker_plays_a_video_under_confinement() {
        use hqchat_media_sandbox::sparse::whole;
        use hqchat_media_sandbox::video::{self, Want};
        let _serial = serial();
        let clip = whole(include_bytes!("fixtures/clip-sound.mp4"));
        let sandbox = Sandbox::new(worker(), Limits::video());
        let Output::Bytes(info) = sandbox.run(Job::ProbeVideo, &clip).unwrap() else {
            panic!("no probe")
        };
        let info = video::VideoInfo::from_bytes(&info).unwrap();
        assert_eq!((info.width, info.height, info.frames), (96, 64, 10));
        assert_eq!((info.audio_rate, info.audio_channels), (48_000, 1));
        let input = video::decode_input(3, 4, &clip);
        match sandbox.run(Job::DecodeVideo, &input).unwrap() {
            Output::Video {
                times_us, pixels, ..
            } => {
                assert_eq!(times_us, [300_000, 400_000, 500_000, 600_000]);
                assert_eq!(pixels.len(), 96 * 64 * 4 * 4);
            }
            other => panic!("{other:?}"),
        }
        match sandbox.run(Job::VideoKeyframes, &clip).unwrap() {
            Output::Video { times_us, .. } => assert_eq!(times_us, [0, 500_000]),
            other => panic!("{other:?}"),
        }
        let want = video::ranges_input(Want::Run { first: 3, count: 4 }, &clip);
        let Output::Bytes(ranges) = sandbox.run(Job::VideoRanges, &want).unwrap() else {
            panic!("no ranges")
        };
        assert!(!video::ranges_from_bytes(&ranges).unwrap().is_empty());
        let Output::Bytes(sound) = sandbox
            .run(Job::DecodeAudio, &video::audio_input(0, 500_000, &clip))
            .unwrap()
        else {
            panic!("no sound")
        };
        let pcm = video::Pcm::from_bytes(&sound).unwrap();
        assert_eq!((pcm.rate, pcm.channels, pcm.start_us), (48_000, 1, 0));
        assert!(pcm.samples.len() >= 48_000);
    }

    #[test]
    fn the_real_worker_cleans_text_under_confinement() {
        let _serial = serial();
        let sandbox = Sandbox::new(worker(), Limits::default());
        let out = sandbox
            .run(Job::CleanText, "a\r\nb\u{202e}c".as_bytes())
            .unwrap();
        assert_eq!(out, Output::Bytes(b"a\nbc".to_vec()));
        let err = sandbox.run(Job::CleanText, b"\xff").unwrap_err();
        assert!(
            matches!(
                err,
                SandboxError::Refused(hqchat_media_sandbox::JobError::Corrupt)
            ),
            "{err:?}"
        );
    }

    #[test]
    fn a_confined_worker_is_killed_when_it_opens_a_file() {
        let _serial = serial();
        let status = Command::new(worker())
            .args([
                "--memory-mib",
                "128",
                "--cpu-seconds",
                "5",
                "--probe-open",
                "/etc/hostname",
            ])
            .status()
            .unwrap();
        assert_eq!(status.signal(), Some(libc_sigsys()), "{status:?}");
    }

    #[test]
    fn the_worker_refuses_bad_arguments() {
        let _serial = serial();
        for args in [
            vec![],
            vec!["--memory-mib", "1", "--cpu-seconds", "5"],
            vec!["--memory-mib", "128", "--cpu-seconds", "0"],
            vec!["--cpu-seconds", "5", "--memory-mib", "128"],
            vec!["--memory-mib", "+128", "--cpu-seconds", "5"],
        ] {
            let status = Command::new(worker()).args(&args).status().unwrap();
            assert_eq!(status.code(), Some(2), "{args:?}");
        }
    }

    /// SIGSYS: what the kernel sends for a syscall outside the filter.
    fn libc_sigsys() -> i32 {
        31
    }

    /// Holds the Linux tests to one at a time. A test still writing its fake
    /// worker would otherwise leak the open file into a process another
    /// test is starting, and running that script fails with ETXTBSY.
    static SERIAL: Mutex<()> = Mutex::new(());

    fn serial() -> MutexGuard<'static, ()> {
        SERIAL
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
    }

    /// A stand-in worker: a shell script, since the real one never misbehaves.
    struct Fake {
        dir: PathBuf,
    }

    impl Fake {
        fn new(name: &str, script: &str, answer: Option<&[u8]>) -> Self {
            let dir =
                std::env::temp_dir().join(format!("hqchat-sandbox-{name}-{}", std::process::id()));
            fs::create_dir_all(&dir).unwrap();
            let mut body = String::from("#!/bin/sh\n");
            if let Some(answer) = answer {
                let file = dir.join("answer");
                fs::write(&file, answer).unwrap();
                body.push_str(&format!("exec /bin/cat '{}'\n", file.display()));
            } else {
                body.push_str(script);
            }
            let path = dir.join("worker");
            fs::write(&path, body).unwrap();
            fs::set_permissions(&path, fs::Permissions::from_mode(0o700)).unwrap();
            Self { dir }
        }

        fn sandbox(&self, limits: Limits) -> Sandbox {
            Sandbox::new(self.dir.join("worker"), limits)
        }
    }

    impl Drop for Fake {
        fn drop(&mut self) {
            let _ = fs::remove_dir_all(&self.dir);
        }
    }

    fn echo(confinement: Confinement, bytes: &[u8]) -> Vec<u8> {
        Response::Done {
            confinement,
            output: Output::Bytes(bytes.to_vec()),
        }
        .encode()
        .unwrap()
    }

    #[test]
    fn a_hanging_worker_is_killed_at_the_deadline() {
        let _serial = serial();
        let fake = Fake::new("hang", "exec /bin/sleep 30\n", None);
        let limits = Limits {
            wall_seconds: 1,
            ..Limits::default()
        };
        let started = std::time::Instant::now();
        let err = fake.sandbox(limits).self_test().unwrap_err();
        assert!(matches!(err, SandboxError::Timeout), "{err:?}");
        assert!(started.elapsed() < std::time::Duration::from_secs(5));
    }

    #[test]
    fn a_failing_worker_is_a_crash() {
        let _serial = serial();
        let fake = Fake::new("crash", "exit 1\n", None);
        let err = fake.sandbox(Limits::default()).self_test().unwrap_err();
        assert!(matches!(err, SandboxError::Crashed), "{err:?}");
    }

    #[test]
    fn garbage_is_a_protocol_error() {
        let _serial = serial();
        let fake = Fake::new("garbage", "", Some(b"this is not a frame"));
        let err = fake.sandbox(Limits::default()).self_test().unwrap_err();
        assert!(
            matches!(err, SandboxError::Protocol(FrameError::BadMagic)),
            "{err:?}"
        );
    }

    #[test]
    fn a_worker_reporting_less_confinement_is_refused() {
        let _serial = serial();
        let probe = b"hqchat media sandbox self-test";
        let fake = Fake::new(
            "unconfined",
            "",
            Some(&echo(Confinement::ResourceLimitsOnly, probe)),
        );
        let err = fake.sandbox(Limits::default()).self_test().unwrap_err();
        assert!(matches!(err, SandboxError::Unconfined), "{err:?}");
    }

    #[test]
    fn a_wrong_answer_is_invalid() {
        let _serial = serial();
        let fake = Fake::new(
            "wrong",
            "",
            Some(&echo(Confinement::Full, b"something else")),
        );
        let err = fake.sandbox(Limits::default()).self_test().unwrap_err();
        assert!(
            matches!(
                err,
                SandboxError::Invalid(ValidationError::SelfTestMismatch)
            ),
            "{err:?}"
        );
    }

    #[test]
    fn a_flood_is_cut_off() {
        let _serial = serial();
        let fake = Fake::new("flood", "exec /bin/cat /dev/zero\n", None);
        let limits = Limits {
            max_output_bytes: 1024,
            ..Limits::default()
        };
        let err = fake.sandbox(limits).self_test().unwrap_err();
        assert!(
            matches!(err, SandboxError::Protocol(FrameError::TooLarge)),
            "{err:?}"
        );
    }
}
