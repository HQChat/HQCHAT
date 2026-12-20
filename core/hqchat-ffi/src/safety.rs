//! The safety engine for the apps: after the media firewall decodes a
//! received picture, the app asks [`SafetyEngine::review`] how to show it,
//! and shows [`safety_blur`]'s pixels until the receiver taps "show anyway".
//! Nothing here reports or sends anything.

use std::sync::Mutex;

use hqchat_safety as safety;

/// Why the safety engine refused.
#[derive(Debug, Clone, PartialEq, Eq, thiserror::Error, uniffi::Error)]
pub enum SafetyError {
    /// The model file is not the one this build accepts.
    #[error("wrong model")]
    WrongModel,
    /// The classifier failed.
    #[error("classifier: {reason}")]
    Classifier {
        /// Why.
        reason: String,
    },
    /// The pixels are not `width × height` RGBA8 within the limits.
    #[error("picture: {reason}")]
    Picture {
        /// Why.
        reason: String,
    },
}

impl From<safety::Error> for SafetyError {
    fn from(e: safety::Error) -> Self {
        match e {
            safety::Error::WrongModel => SafetyError::WrongModel,
            safety::Error::Picture(why) => SafetyError::Picture {
                reason: why.to_owned(),
            },
            other => SafetyError::Classifier {
                reason: other.to_string(),
            },
        }
    }
}

/// How a picture is shown.
#[derive(Debug, Clone, Copy, PartialEq, Eq, uniffi::Enum)]
pub enum SafetyTier {
    /// As it is.
    Clear,
    /// Blurred, with "show anyway".
    Sensitive,
    /// Blurred, with a strong warning.
    Explicit,
}

/// The engine's verdict, for this device only.
#[derive(Debug, Clone, Copy, PartialEq, uniffi::Record)]
pub struct SafetyVerdict {
    /// How it is shown.
    pub tier: SafetyTier,
    /// The highest explicit score of any view, 0 to 1.
    pub explicit: f32,
    /// The highest suggestive score of any view, 0 to 1.
    pub suggestive: f32,
    /// Views classified, the whole picture included.
    pub views: u32,
}

/// The classifier, loaded once from the model file the app ships.
#[derive(uniffi::Object)]
pub struct SafetyEngine {
    // tract's plan is not shared across threads; one review at a time.
    classifier: Mutex<safety::Classifier>,
}

#[uniffi::export]
impl SafetyEngine {
    /// Loads the model file; refuses any but the one this build pins.
    #[uniffi::constructor]
    pub fn new(model: Vec<u8>) -> Result<Self, SafetyError> {
        Ok(Self {
            classifier: Mutex::new(safety::Classifier::load(&model)?),
        })
    }

    /// Classifies decoded RGBA8 pixels, whole and in tiles.
    pub fn review(
        &self,
        width: u32,
        height: u32,
        rgba: Vec<u8>,
    ) -> Result<SafetyVerdict, SafetyError> {
        let classifier = self
            .classifier
            .lock()
            .map_err(|_| SafetyError::Classifier {
                reason: "a previous review panicked".into(),
            })?;
        let v = safety::review(&*classifier, &rgba, width, height)?;
        Ok(SafetyVerdict {
            tier: match v.tier {
                safety::Tier::Clear => SafetyTier::Clear,
                safety::Tier::Sensitive => SafetyTier::Sensitive,
                safety::Tier::Explicit => SafetyTier::Explicit,
            },
            explicit: v.explicit,
            suggestive: v.suggestive,
            views: u32::try_from(v.views).unwrap_or(u32::MAX),
        })
    }
}

/// The picture blurred past recognition, same size, RGBA8.
#[uniffi::export]
pub fn safety_blur(width: u32, height: u32, rgba: Vec<u8>) -> Result<Vec<u8>, SafetyError> {
    Ok(safety::blur(&rgba, width, height)?)
}
