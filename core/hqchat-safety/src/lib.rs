//! The on-device safety engine.
//!
//! A received picture, once the media firewall has decoded it, is classified
//! here before any of its pixels reach the platform UI. Sensitive pictures
//! are blurred by [`blur`]; the app shows the blurred pixels until the
//! receiver chooses "show anyway". Nothing the engine sees is reported or
//! leaves the device.
//!
//! It is a courtesy filter, not a security boundary: adversarial noise can
//! evade a classifier. To miss less, a large picture is classified whole and
//! in overlapping tiles, and the worst view decides.
//!
//! The classifier is GantMan/nsfw_model 1.2.0 (MobileNetV2, 224 × 224, MIT),
//! run in pure Rust by tract. [`Classifier::load`] refuses any model file but
//! the one whose SHA-256 is [`MODEL_SHA256`], so the weights the app ships
//! are the weights this code was written for.

use sha2::{Digest, Sha256};
use thiserror::Error;
use tract_tflite::prelude::*;

/// SHA-256 of the only model file accepted
/// (`native/safety-model/package.nix` installs it).
pub const MODEL_SHA256: &str = "380f98f7685f9d8a386f8cc595b6dfcb972989aae3d1b8b270d3a4a5b96fab40";
/// The side, in pixels, of the square the classifier sees.
pub const SIDE: u32 = 224;
/// The widest or tallest picture reviewed or blurred.
pub const MAX_DIMENSION: u32 = 16_384;
/// The most tiles a picture is cut into, besides the whole view.
pub const MAX_TILES: usize = 16;
/// Cells along a blurred picture's longer side: little enough that no detail
/// survives.
const BLUR_CELLS: u32 = 12;

/// Thresholds on the classifier's scores, over the worst view.
const EXPLICIT_AT: f32 = 0.5;
const SENSITIVE_EXPLICIT_AT: f32 = 0.25;
const SENSITIVE_SUGGESTIVE_AT: f32 = 0.5;

/// What went wrong.
#[derive(Debug, Error, Clone, PartialEq, Eq)]
#[non_exhaustive]
pub enum Error {
    /// The model file is not the pinned one.
    #[error("the model file is not the one this build accepts")]
    WrongModel,
    /// The model would not load or run.
    #[error("the classifier failed: {0}")]
    Model(String),
    /// Pixels that are not `width × height` RGBA8, or too large a picture.
    #[error("the picture is not {0}")]
    Picture(&'static str),
}

/// The classifier's five scores for one view, which sum to about 1.
#[derive(Debug, Clone, Copy, PartialEq, Default)]
pub struct Scores {
    /// Drawings that are safe for work.
    pub drawings: f32,
    /// Explicit drawings.
    pub hentai: f32,
    /// Safe for work photographs.
    pub neutral: f32,
    /// Pornographic photographs.
    pub porn: f32,
    /// Sexually suggestive, not pornographic.
    pub sexy: f32,
}

impl Scores {
    fn explicit(&self) -> f32 {
        self.porn + self.hentai
    }
}

/// How a picture is shown.
#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord)]
pub enum Tier {
    /// Shown as it is.
    Clear,
    /// Blurred, with "show anyway".
    Sensitive,
    /// Blurred, with a strong warning.
    Explicit,
}

/// The engine's verdict on a picture: its tier and the worst scores of any
/// view, for the app's own records only.
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct Verdict {
    /// How it is shown.
    pub tier: Tier,
    /// The highest pornographic-or-explicit score of any view.
    pub explicit: f32,
    /// The highest suggestive score of any view.
    pub suggestive: f32,
    /// How many views were classified, the whole picture included.
    pub views: usize,
}

/// Scores one view: `SIDE × SIDE` RGB in 0..=1, row by row.
pub trait Scorer {
    /// The view's scores.
    fn score(&self, rgb: &[f32]) -> Result<Scores, Error>;
}

/// The pinned classifier, loaded and ready to run.
pub struct Classifier {
    plan: Arc<TypedRunnableModel>,
}

impl Classifier {
    /// Loads the model file; refuses any but the pinned one.
    pub fn load(model: &[u8]) -> Result<Self, Error> {
        let digest = hex::encode(Sha256::digest(model));
        if digest != MODEL_SHA256 {
            return Err(Error::WrongModel);
        }
        let plan = tract_tflite::tflite()
            .model_for_read(&mut &model[..])
            .and_then(|m| m.into_optimized())
            .and_then(|m| m.into_runnable())
            .map_err(|e| Error::Model(e.to_string()))?;
        Ok(Self { plan })
    }
}

impl Scorer for Classifier {
    fn score(&self, rgb: &[f32]) -> Result<Scores, Error> {
        let side = usize_of(SIDE)?;
        let input = Tensor::from_shape(&[1, side, side, 3], rgb)
            .map_err(|e| Error::Model(e.to_string()))?;
        let out = self
            .plan
            .run(tvec!(input.into()))
            .map_err(|e| Error::Model(e.to_string()))?;
        let view = out
            .first()
            .ok_or_else(|| Error::Model("no output".into()))?
            .to_plain_array_view::<f32>()
            .map_err(|e| Error::Model(e.to_string()))?;
        let scores: Vec<f32> = view.iter().copied().collect();
        match *scores.as_slice() {
            [drawings, hentai, neutral, porn, sexy] => Ok(Scores {
                drawings,
                hentai,
                neutral,
                porn,
                sexy,
            }),
            _ => Err(Error::Model("expected five scores".into())),
        }
    }
}

/// A rectangle of the picture, in pixels.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
struct Rect {
    x: u32,
    y: u32,
    w: u32,
    h: u32,
}

fn usize_of(n: u32) -> Result<usize, Error> {
    usize::try_from(n).map_err(|_| Error::Picture("addressable"))
}

/// Checks that `rgba` is `width × height` RGBA8 within the limits.
fn check(rgba: &[u8], width: u32, height: u32) -> Result<(), Error> {
    if width == 0 || height == 0 || width > MAX_DIMENSION || height > MAX_DIMENSION {
        return Err(Error::Picture("within 1..=16384 pixels a side"));
    }
    let len = usize_of(width)?
        .checked_mul(usize_of(height)?)
        .and_then(|n| n.checked_mul(4))
        .ok_or(Error::Picture("addressable"))?;
    if rgba.len() != len {
        return Err(Error::Picture("width × height RGBA8"));
    }
    Ok(())
}

/// Positions of `n` windows of `size` along `dim`, evenly spread, the first
/// at 0 and the last flush with the end.
fn spread(dim: u32, size: u32, n: u32) -> Vec<u32> {
    let room = dim.saturating_sub(size);
    let gaps = n.saturating_sub(1).max(1);
    (0..n)
        .map(|i| {
            let at = u64::from(room)
                .saturating_mul(u64::from(i))
                .checked_div(u64::from(gaps))
                .unwrap_or(0);
            u32::try_from(at).unwrap_or(room)
        })
        .collect()
}

/// The views a picture is classified in: itself, and if it is large enough
/// to hide a small region, overlapping square tiles half its shorter side
/// wide (never under [`SIDE`]), at most four along each axis.
fn views(width: u32, height: u32) -> Vec<Rect> {
    let mut out = vec![Rect {
        x: 0,
        y: 0,
        w: width,
        h: height,
    }];
    if width.max(height) < SIDE.saturating_mul(2) {
        return out;
    }
    let tile = (width.min(height) / 2).max(SIDE).min(width.min(height));
    let along = |dim: u32| {
        // Windows at half-tile strides, capped at four.
        let strides = dim.saturating_sub(tile).div_ceil((tile / 2).max(1));
        strides.saturating_add(1).min(4)
    };
    for y in spread(height, tile, along(height)) {
        for x in spread(width, tile, along(width)) {
            if out.len() > MAX_TILES {
                return out;
            }
            out.push(Rect {
                x,
                y,
                w: tile,
                h: tile,
            });
        }
    }
    out
}

/// The average RGBA8 of each cell when `rect` is cut into `cols × rows`.
/// Every cell averages at least one pixel, so a rectangle smaller than the
/// grid is stretched rather than left with holes.
fn area_average(
    rgba: &[u8],
    width: u32,
    rect: Rect,
    cols: u32,
    rows: u32,
) -> Result<Vec<[u8; 4]>, Error> {
    let stride = usize_of(width)?
        .checked_mul(4)
        .ok_or(Error::Picture("addressable"))?;
    let bounds = |i: u32, n: u32, extent: u32| {
        let lo = u64::from(extent)
            .saturating_mul(u64::from(i))
            .checked_div(u64::from(n))
            .unwrap_or(0);
        let hi = u64::from(extent)
            .saturating_mul(u64::from(i).saturating_add(1))
            .checked_div(u64::from(n))
            .unwrap_or(0);
        let lo = u32::try_from(lo).unwrap_or(extent);
        let hi = u32::try_from(hi)
            .unwrap_or(extent)
            .max(lo.saturating_add(1));
        (lo, hi.min(extent).max(lo.saturating_add(1)))
    };
    let mut out = Vec::with_capacity(usize_of(cols)?.saturating_mul(usize_of(rows)?));
    for row in 0..rows {
        let (y0, y1) = bounds(row, rows, rect.h);
        for col in 0..cols {
            let (x0, x1) = bounds(col, cols, rect.w);
            let mut sum = [0u64; 4];
            let mut count = 0u64;
            for y in y0..y1 {
                let line = usize_of(rect.y.saturating_add(y))?
                    .checked_mul(stride)
                    .ok_or(Error::Picture("addressable"))?;
                let start = usize_of(rect.x.saturating_add(x0))?
                    .checked_mul(4)
                    .and_then(|o| o.checked_add(line))
                    .ok_or(Error::Picture("addressable"))?;
                let end = usize_of(rect.x.saturating_add(x1))?
                    .checked_mul(4)
                    .and_then(|o| o.checked_add(line))
                    .ok_or(Error::Picture("addressable"))?;
                let pixels = rgba
                    .get(start..end)
                    .ok_or(Error::Picture("width × height RGBA8"))?;
                for px in pixels.chunks_exact(4) {
                    for (s, v) in sum.iter_mut().zip(px) {
                        *s = s.saturating_add(u64::from(*v));
                    }
                    count = count.saturating_add(1);
                }
            }
            let avg =
                sum.map(|s| u8::try_from(s.checked_div(count).unwrap_or(0)).unwrap_or(u8::MAX));
            out.push(avg);
        }
    }
    Ok(out)
}

/// One view as the classifier takes it: area-averaged to `SIDE × SIDE`,
/// flattened over white, scaled to 0..=1.
fn sample(rgba: &[u8], width: u32, rect: Rect) -> Result<Vec<f32>, Error> {
    let cells = area_average(rgba, width, rect, SIDE, SIDE)?;
    let mut rgb = Vec::with_capacity(cells.len().saturating_mul(3));
    for [r, g, b, a] in cells {
        let alpha = f32::from(a) / 255.0;
        for c in [r, g, b] {
            rgb.push((f32::from(c) * alpha + 255.0 * (1.0 - alpha)) / 255.0);
        }
    }
    Ok(rgb)
}

/// Classifies a decoded picture, whole and in tiles, and gives the tier its
/// worst view earns.
pub fn review(scorer: &dyn Scorer, rgba: &[u8], width: u32, height: u32) -> Result<Verdict, Error> {
    check(rgba, width, height)?;
    let views = views(width, height);
    let mut explicit = 0.0f32;
    let mut suggestive = 0.0f32;
    for rect in &views {
        let s = scorer.score(&sample(rgba, width, *rect)?)?;
        explicit = explicit.max(s.explicit());
        suggestive = suggestive.max(s.sexy);
    }
    let tier = if explicit >= EXPLICIT_AT {
        Tier::Explicit
    } else if explicit >= SENSITIVE_EXPLICIT_AT || suggestive >= SENSITIVE_SUGGESTIVE_AT {
        Tier::Sensitive
    } else {
        Tier::Clear
    };
    Ok(Verdict {
        tier,
        explicit,
        suggestive,
        views: views.len(),
    })
}

/// The picture blurred past recognition, same size: averaged down to a
/// dozen cells along its longer side, then smoothly stretched back.
pub fn blur(rgba: &[u8], width: u32, height: u32) -> Result<Vec<u8>, Error> {
    check(rgba, width, height)?;
    let long = width.max(height);
    let cell = long.div_ceil(BLUR_CELLS).max(1);
    let cols = width.div_ceil(cell).max(1);
    let rows = height.div_ceil(cell).max(1);
    let whole = Rect {
        x: 0,
        y: 0,
        w: width,
        h: height,
    };
    let grid = area_average(rgba, width, whole, cols, rows)?;
    let at = |c: u32, r: u32| -> [u8; 4] {
        let i = r
            .min(rows.saturating_sub(1))
            .saturating_mul(cols)
            .saturating_add(c.min(cols.saturating_sub(1)));
        usize::try_from(i)
            .ok()
            .and_then(|i| grid.get(i))
            .copied()
            .unwrap_or([0; 4])
    };
    // Bilinear stretch in 8-bit fixed point, sampling at cell centres.
    let coord = |p: u32, n: u32, extent: u32| -> (u32, u64) {
        // Position in cell units ×256, shifted by half a cell.
        let pos = u64::from(p)
            .saturating_mul(2)
            .saturating_add(1)
            .saturating_mul(u64::from(n))
            .saturating_mul(128)
            .checked_div(u64::from(extent))
            .unwrap_or(0)
            .saturating_sub(128);
        (u32::try_from(pos >> 8).unwrap_or(0), pos & 0xff)
    };
    let mut out = Vec::with_capacity(rgba.len());
    for y in 0..height {
        let (r0, fy) = coord(y, rows, height);
        for x in 0..width {
            let (c0, fx) = coord(x, cols, width);
            let (a, b, c, d) = (
                at(c0, r0),
                at(c0.saturating_add(1), r0),
                at(c0, r0.saturating_add(1)),
                at(c0.saturating_add(1), r0.saturating_add(1)),
            );
            for k in 0..4 {
                let v = |p: [u8; 4]| u64::from(p.get(k).copied().unwrap_or(0));
                let top = v(a)
                    .saturating_mul(256u64.saturating_sub(fx))
                    .saturating_add(v(b).saturating_mul(fx));
                let bottom = v(c)
                    .saturating_mul(256u64.saturating_sub(fx))
                    .saturating_add(v(d).saturating_mul(fx));
                let mixed = top
                    .saturating_mul(256u64.saturating_sub(fy))
                    .saturating_add(bottom.saturating_mul(fy))
                    >> 16;
                out.push(u8::try_from(mixed).unwrap_or(u8::MAX));
            }
        }
    }
    Ok(out)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn picture(width: u32, height: u32, f: impl Fn(u32, u32) -> [u8; 4]) -> Vec<u8> {
        let mut out = Vec::new();
        for y in 0..height {
            for x in 0..width {
                out.extend_from_slice(&f(x, y));
            }
        }
        out
    }

    /// Flags a view when more than 5% of it is pure red: a stand-in for a
    /// classifier, to show what tiling catches.
    struct RedPatch;
    impl Scorer for RedPatch {
        fn score(&self, rgb: &[f32]) -> Result<Scores, Error> {
            let red = rgb
                .chunks_exact(3)
                .filter(|p| p[0] > 0.9 && p[1] < 0.1 && p[2] < 0.1)
                .count();
            let share = red as f32 / (rgb.len() / 3) as f32;
            Ok(Scores {
                porn: if share > 0.05 { 0.9 } else { 0.0 },
                neutral: if share > 0.05 { 0.1 } else { 1.0 },
                ..Scores::default()
            })
        }
    }

    #[test]
    fn a_small_region_in_a_large_picture_is_caught_by_a_tile() {
        // 150 × 150 red in 2000 × 1000 white: about 1% of the whole view.
        let p = picture(2000, 1000, |x, y| {
            if (1700..1850).contains(&x) && (100..250).contains(&y) {
                [255, 0, 0, 255]
            } else {
                [255, 255, 255, 255]
            }
        });
        let v = review(&RedPatch, &p, 2000, 1000).unwrap();
        assert_eq!(v.tier, Tier::Explicit);
        assert!(v.views > 1);

        let small = picture(300, 300, |x, y| {
            if x < 40 && y < 40 {
                [255, 0, 0, 255]
            } else {
                [255, 255, 255, 255]
            }
        });
        let v = review(&RedPatch, &small, 300, 300).unwrap();
        assert_eq!(v.views, 1, "a small picture is only seen whole");
        assert_eq!(v.tier, Tier::Clear, "1.8% of it is not flagged");
    }

    #[test]
    fn tiles_cover_the_picture_and_stay_few() {
        for (w, h) in [(448, 448), (4000, 300), (16_384, 16_384), (500, 10_000)] {
            let vs = views(w, h);
            assert!(vs.len() <= MAX_TILES + 1, "{w}×{h}: {}", vs.len());
            for r in &vs[1..] {
                assert!(r.x + r.w <= w && r.y + r.h <= h, "{w}×{h}: {r:?}");
            }
            let right = vs[1..].iter().map(|r| r.x + r.w).max().unwrap();
            let bottom = vs[1..].iter().map(|r| r.y + r.h).max().unwrap();
            assert_eq!((right, bottom), (w, h), "tiles reach the far edges");
        }
        assert_eq!(views(447, 100).len(), 1);
    }

    #[test]
    fn a_blur_leaves_no_detail() {
        let p = picture(640, 480, |x, y| {
            if (x / 4 + y / 4) % 2 == 0 {
                [0, 0, 0, 255]
            } else {
                [255, 255, 255, 255]
            }
        });
        let b = blur(&p, 640, 480).unwrap();
        assert_eq!(b.len(), p.len());
        let (lo, hi) = b
            .chunks_exact(4)
            .fold((255u8, 0u8), |(lo, hi), px| (lo.min(px[0]), hi.max(px[0])));
        assert!(
            hi - lo < 16,
            "a fine checkerboard averages to grey: {lo}..{hi}"
        );
        assert_eq!(b, blur(&p, 640, 480).unwrap(), "deterministic");

        let tiny = picture(1, 1, |_, _| [9, 8, 7, 255]);
        assert_eq!(blur(&tiny, 1, 1).unwrap(), vec![9, 8, 7, 255]);
    }

    #[test]
    fn pixels_must_match_their_size() {
        assert!(blur(&[0; 15], 2, 2).is_err());
        assert!(review(&RedPatch, &[0; 16], 2, 2).is_ok());
        assert!(review(&RedPatch, &[], 0, 0).is_err());
        assert!(blur(&[0; 4], MAX_DIMENSION + 1, 1).is_err());
    }

    #[test]
    fn only_the_pinned_model_loads() {
        assert_eq!(
            Classifier::load(b"not a model").err(),
            Some(Error::WrongModel)
        );
    }

    /// The real classifier, from `nix develop` (HQCHAT_SAFETY_MODEL).
    fn classifier() -> Classifier {
        let path = std::env::var("HQCHAT_SAFETY_MODEL")
            .expect("run inside `nix develop`, which sets HQCHAT_SAFETY_MODEL");
        Classifier::load(&std::fs::read(path).unwrap()).unwrap()
    }

    #[test]
    fn the_real_classifier_leaves_plain_pictures_clear() {
        let c = classifier();
        for (w, h, f) in [
            (
                224,
                224,
                Box::new(|_, _| [128u8, 128, 128, 255]) as Box<dyn Fn(u32, u32) -> [u8; 4]>,
            ),
            (
                800,
                600,
                Box::new(|x, y| [(x % 256) as u8, (y % 256) as u8, 200, 255]),
            ),
            (
                1200,
                1200,
                Box::new(|x, _| {
                    if x < 600 {
                        [20, 60, 160, 255]
                    } else {
                        [240, 240, 230, 255]
                    }
                }),
            ),
        ] {
            let p = picture(w, h, f);
            let v = review(&c, &p, w, h).unwrap();
            assert_eq!(v.tier, Tier::Clear, "{w}×{h}: {v:?}");
        }
    }
}
