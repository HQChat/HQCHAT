//! Runs the translated worker. Only in a build that has it: run with
//! `HQCHAT_MEDIA_WASM=$(core/hqchat-media-wasm-host/generate.sh)`.

use hqchat_media_sandbox::{Confinement, Job, Limits, Output, host, sparse, video};
use hqchat_media_wasm_host::{AVAILABLE, FUEL_PER_CPU_SECOND, WasmError, respond};

fn run(job: Job, input: &[u8], limits: &Limits, fuel: u64) -> Result<Output, String> {
    let request = host::request(job, input, limits).unwrap();
    let cap = usize::try_from(host::answer_cap(limits)).unwrap();
    let answer = respond(&request, cap, fuel).map_err(|e| format!("{e:?}"))?;
    host::accept(job, input, &answer, limits, Confinement::Wasm).map_err(|e| format!("{e:?}"))
}

fn fuel(limits: &Limits) -> u64 {
    FUEL_PER_CPU_SECOND * u64::from(limits.cpu_seconds)
}

const JPEG: &[u8] = include_bytes!("../../hqchat-media-sandbox/tests/fixtures/progressive.jpg");
const CLIP: &[u8] = include_bytes!("../../hqchat-media-sandbox/tests/fixtures/clip-sound.mp4");

#[test]
fn without_the_translated_worker_every_job_is_refused() {
    if AVAILABLE {
        return;
    }
    assert_eq!(respond(b"", 64, 1), Err(WasmError::Unavailable));
}

#[test]
fn it_decodes_a_jpeg_and_claims_wasm_confinement() {
    if !AVAILABLE {
        return;
    }
    let l = Limits::default();
    match run(Job::DecodeJpeg, JPEG, &l, fuel(&l)).unwrap() {
        Output::Image {
            width,
            height,
            pixels,
        } => {
            assert!(width > 0 && height > 0);
            assert_eq!(pixels.len(), usize::try_from(width * height * 4).unwrap());
        }
        other => panic!("{other:?}"),
    }
    let request = host::request(Job::DecodeJpeg, JPEG, &l).unwrap();
    let answer = respond(&request, 1 << 24, fuel(&l)).unwrap();
    let err = host::accept(Job::DecodeJpeg, JPEG, &answer, &l, Confinement::Isolated).unwrap_err();
    assert!(format!("{err:?}").contains("onfine"), "{err:?}");
}

#[test]
fn it_runs_the_video_and_sound_jobs() {
    if !AVAILABLE {
        return;
    }
    let l = Limits::video();
    let clip = sparse::whole(CLIP);
    let Output::Bytes(info) = run(Job::ProbeVideo, &clip, &l, fuel(&l)).unwrap() else {
        panic!("no probe")
    };
    let info = video::VideoInfo::from_bytes(&info).unwrap();
    assert_eq!((info.width, info.height, info.frames), (96, 64, 10));
    match run(
        Job::DecodeVideo,
        &video::decode_input(3, 4, &clip),
        &l,
        fuel(&l),
    )
    .unwrap()
    {
        Output::Video { times_us, .. } => {
            assert_eq!(times_us, [300_000, 400_000, 500_000, 600_000])
        }
        other => panic!("{other:?}"),
    }
    let sound = video::audio_input(0, 500_000, &clip);
    assert!(run(Job::DecodeAudio, &sound, &l, fuel(&l)).is_ok());
}

#[test]
fn a_job_that_runs_out_of_fuel_traps_and_the_next_one_runs() {
    if !AVAILABLE {
        return;
    }
    let l = Limits::video();
    let clip = sparse::whole(CLIP);
    let input = video::decode_input(0, 10, &clip);
    let request = host::request(Job::DecodeVideo, &input, &l).unwrap();
    let cap = usize::try_from(host::answer_cap(&l)).unwrap();
    assert_eq!(
        respond(&request, cap, 1000),
        Err(WasmError::Trapped(WasmError::TRAP_UNREACHABLE))
    );
    assert!(run(Job::DecodeVideo, &input, &l, fuel(&l)).is_ok());
}

#[test]
fn an_answer_past_the_cap_is_refused() {
    if !AVAILABLE {
        return;
    }
    let l = Limits::default();
    let request = host::request(Job::DecodeJpeg, JPEG, &l).unwrap();
    assert_eq!(
        respond(&request, 100, fuel(&l)),
        Err(WasmError::AnswerTooLong)
    );
}

#[test]
fn garbage_gets_a_refusal_frame_not_a_crash() {
    if !AVAILABLE {
        return;
    }
    let l = Limits::default();
    let answer = respond(b"\x00\x01garbage", 4096, fuel(&l)).unwrap();
    assert!(host::accept(Job::SelfTest, b"", &answer, &l, Confinement::Wasm).is_err());
}

#[test]
fn jobs_run_side_by_side() {
    if !AVAILABLE {
        return;
    }
    let jobs: Vec<_> = (0..4)
        .map(|_| {
            std::thread::spawn(|| {
                let l = Limits::default();
                run(Job::DecodeJpeg, JPEG, &l, fuel(&l)).is_ok()
            })
        })
        .collect();
    for j in jobs {
        assert!(j.join().unwrap());
    }
}
