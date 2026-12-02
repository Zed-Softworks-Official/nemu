//! The wire format each side of a Local link data channel speaks.
//!
//! A message travels as one or more frames of at most [`MAX_FRAME`] bytes.
//! Each frame is one flag byte followed by a slice of the message: `0` means
//! more frames follow, `1` means this frame ends the message. An empty message
//! is a single frame holding only the `1` flag. The channel is reliable and
//! ordered, so frames arrive in the order they were sent.

use bytes::BytesMut;

pub(crate) const MAX_FRAME: usize = 64 * 1024;
const MAX_SLICE: usize = MAX_FRAME - 1;
const MORE: u8 = 0;
const LAST: u8 = 1;

pub(crate) fn split(message: &[u8]) -> Vec<BytesMut> {
    if message.is_empty() {
        return vec![BytesMut::from(&[LAST][..])];
    }
    let count = message.len().div_ceil(MAX_SLICE);
    message
        .chunks(MAX_SLICE)
        .enumerate()
        .map(|(index, slice)| {
            let mut frame = BytesMut::with_capacity(slice.len() + 1);
            frame.extend_from_slice(&[if index + 1 == count { LAST } else { MORE }]);
            frame.extend_from_slice(slice);
            frame
        })
        .collect()
}

#[derive(Debug, thiserror::Error, PartialEq, Eq)]
pub(crate) enum FrameError {
    #[error("a frame has no flag byte")]
    Empty,
    #[error("a frame has the unknown flag {0}")]
    UnknownFlag(u8),
    #[error("a frame is larger than {MAX_FRAME} bytes")]
    FrameTooLarge,
    #[error("a message is larger than {0} bytes")]
    MessageTooLarge(usize),
}

pub(crate) struct Reassembler {
    partial: Vec<u8>,
    max_message: usize,
}

impl Reassembler {
    pub(crate) fn new(max_message: usize) -> Self {
        Self {
            partial: Vec::new(),
            max_message,
        }
    }

    pub(crate) fn push(&mut self, frame: &[u8]) -> Result<Option<Vec<u8>>, FrameError> {
        if frame.len() > MAX_FRAME {
            return Err(FrameError::FrameTooLarge);
        }
        let (&flag, slice) = frame.split_first().ok_or(FrameError::Empty)?;
        if flag != MORE && flag != LAST {
            return Err(FrameError::UnknownFlag(flag));
        }
        if self.partial.len() + slice.len() > self.max_message {
            return Err(FrameError::MessageTooLarge(self.max_message));
        }
        self.partial.extend_from_slice(slice);
        Ok((flag == LAST).then(|| std::mem::take(&mut self.partial)))
    }
}
