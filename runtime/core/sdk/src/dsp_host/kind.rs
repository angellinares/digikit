use super::table::{KIND_PEER, KIND_SHARC};

/// What kind of host published the table. For logs and HEALTH only: a service never branches on it.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Kind {
    Sharc,
    Peer,
    /// A kind this crate does not know.
    Other(u32),
}

impl Kind {
    pub(super) fn from_word(word: u32) -> Self {
        match word {
            KIND_SHARC => Self::Sharc,
            KIND_PEER => Self::Peer,
            other => Self::Other(other),
        }
    }
}
