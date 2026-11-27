//! Versioned peer renderer section of a `.dkm`. All words are big-endian.
//! The code starts immediately after the header at its sole entry point.

use crate::{keys::Keys, Error, KIND_MACHINE};

pub const MAGIC: u32 = u32::from_be_bytes(*b"DKPR");
pub const ABI: u32 = 1;
pub const HEADER_BYTES: usize = 16;
pub const MAX_CODE_BYTES: usize = 1024;

pub fn has_magic(section: &[u8]) -> bool {
    section.starts_with(&MAGIC.to_be_bytes())
}

pub struct Header {
    device: u32,
    machine_key: u32,
}

impl Header {
    /// Reads just the header when the body length is already known, such as
    /// when inspecting a file on the card without staging or copying its code.
    pub(crate) fn parse(bytes: &[u8], section_size: usize) -> Result<Self, Error> {
        let bytes: &[u8; HEADER_BYTES] = bytes
            .get(..HEADER_BYTES)
            .and_then(|b| b.try_into().ok())
            .ok_or(Error::PeerRenderer)?;
        let abi = u32::from_be_bytes([bytes[4], bytes[5], bytes[6], bytes[7]]);
        let device = u32::from_be_bytes([bytes[8], bytes[9], bytes[10], bytes[11]]);
        let machine_key = u32::from_be_bytes([bytes[12], bytes[13], bytes[14], bytes[15]]);
        let code_len = section_size.saturating_sub(HEADER_BYTES);
        if !has_magic(bytes) || abi != ABI || device == 0 || !valid_code_len(code_len) {
            return Err(Error::PeerRenderer);
        }
        Ok(Self {
            device,
            machine_key,
        })
    }

    pub fn encode(device: u32, machine_key: u32) -> [u8; HEADER_BYTES] {
        let mut out = [0; HEADER_BYTES];
        for (word, dest) in [MAGIC, ABI, device, machine_key]
            .into_iter()
            .zip(out.chunks_exact_mut(4))
        {
            dest.copy_from_slice(&word.to_be_bytes());
        }
        out
    }

    pub fn device(&self) -> u32 {
        self.device
    }

    pub fn machine_key(&self) -> u32 {
        self.machine_key
    }

    pub(crate) fn check_table(&self, table: &[u8]) -> Result<(), Error> {
        check_machine_table(self.machine_key(), table)
    }
}

/// The header table of a peer section (renderer or voice) holds exactly the machine `machine_key` and no effect.
pub(crate) fn check_machine_table(machine_key: u32, table: &[u8]) -> Result<(), Error> {
    if table.len() > crate::keys::BOOT_TABLE_MAX {
        return Err(Error::PeerRenderer);
    }
    let keys = Keys::parse(table).map_err(|_| Error::Register)?;
    if !keys.has_key(KIND_MACHINE, machine_key)
        || keys.machine_keys().count() != 1
        || keys.fx_keys().next().is_some()
    {
        return Err(Error::PeerRenderer);
    }
    Ok(())
}

pub fn valid_code_len(len: usize) -> bool {
    (2..=MAX_CODE_BYTES).contains(&len) && len.is_multiple_of(2)
}

pub struct Renderer<'a> {
    header: Header,
    code: &'a [u8],
}

impl<'a> Renderer<'a> {
    pub fn parse(section: &'a [u8], table: &[u8]) -> Result<Self, Error> {
        let header = Header::parse(section, section.len())?;
        header.check_table(table)?;
        Ok(Self {
            header,
            code: &section[HEADER_BYTES..],
        })
    }

    pub fn header(&self) -> &Header {
        &self.header
    }

    pub fn code(&self) -> &'a [u8] {
        self.code
    }
}
