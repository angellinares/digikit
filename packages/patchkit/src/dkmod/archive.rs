//! The zip container of a `.dkmod`: written deterministically (the given order, modification time 1980-01-01, fixed permissions, deflate
//! level 9), read through the central directory. No zip64, no encryption, no multi-disk.

use crate::error::*;
use flate2::{Compression, Crc, read::DeflateDecoder, write::DeflateEncoder};
use std::io::{Read, Write};

const LOCAL: u32 = 0x0403_4b50;
const CENTRAL: u32 = 0x0201_4b50;
const END: u32 = 0x0605_4b50;
/// 1980-01-01 in MS-DOS date format; the time is 0.
const DOS_DATE: u16 = 0x0021;
/// Unix, zip version 2.0.
const MADE_BY: u16 = (3 << 8) | 20;
const NEEDED: u16 = 20;
/// UTF-8 names.
const UTF8: u16 = 0x0800;
const MODE: u32 = 0o100_644 << 16;
/// What one entry and the whole archive may hold once inflated (a `.dkmod` is source text).
const MAX_ENTRY: u64 = 64 << 20;
const MAX_TOTAL: u64 = 256 << 20;

fn put16(o: &mut Vec<u8>, v: u16) {
    o.extend_from_slice(&v.to_le_bytes());
}
fn put32(o: &mut Vec<u8>, v: u32) {
    o.extend_from_slice(&v.to_le_bytes());
}

fn crc32(data: &[u8]) -> u32 {
    let mut c = Crc::new();
    c.update(data);
    c.sum()
}

/// The archive of `entries` (name, bytes), in that order.
pub fn write(entries: &[(String, Vec<u8>)]) -> Result<Vec<u8>> {
    let mut out = Vec::new();
    let mut central = Vec::new();
    for (name, data) in entries {
        let mut enc = DeflateEncoder::new(Vec::new(), Compression::best());
        enc.write_all(data).map_err(|e| err!("deflate: {e}"))?;
        let packed = enc.finish().map_err(|e| err!("deflate: {e}"))?;
        let (crc, flags) = (crc32(data), if name.is_ascii() { 0 } else { UTF8 });
        let big = |n: usize| u32::try_from(n).map_err(|_| err!("{name}: too large for a .dkmod"));
        let (size, csize, offset) = (big(data.len())?, big(packed.len())?, big(out.len())?);
        let name_len =
            u16::try_from(name.len()).map_err(|_| err!("{name}: the name is too long"))?;
        put32(&mut out, LOCAL);
        put16(&mut out, NEEDED);
        put16(&mut out, flags);
        put16(&mut out, 8);
        put16(&mut out, 0);
        put16(&mut out, DOS_DATE);
        put32(&mut out, crc);
        put32(&mut out, csize);
        put32(&mut out, size);
        put16(&mut out, name_len);
        put16(&mut out, 0);
        out.extend_from_slice(name.as_bytes());
        out.extend_from_slice(&packed);

        put32(&mut central, CENTRAL);
        put16(&mut central, MADE_BY);
        put16(&mut central, NEEDED);
        put16(&mut central, flags);
        put16(&mut central, 8);
        put16(&mut central, 0);
        put16(&mut central, DOS_DATE);
        put32(&mut central, crc);
        put32(&mut central, csize);
        put32(&mut central, size);
        put16(&mut central, name_len);
        put16(&mut central, 0); // extra
        put16(&mut central, 0); // comment
        put16(&mut central, 0); // disk
        put16(&mut central, 0); // internal attributes
        put32(&mut central, MODE);
        put32(&mut central, offset);
        central.extend_from_slice(name.as_bytes());
    }
    let count = u16::try_from(entries.len()).map_err(|_| err!("too many files for a .dkmod"))?;
    let start = u32::try_from(out.len()).map_err(|_| err!("a .dkmod is too large"))?;
    let central_len = u32::try_from(central.len()).map_err(|_| err!("a .dkmod is too large"))?;
    out.extend_from_slice(&central);
    put32(&mut out, END);
    put16(&mut out, 0);
    put16(&mut out, 0);
    put16(&mut out, count);
    put16(&mut out, count);
    put32(&mut out, central_len);
    put32(&mut out, start);
    put16(&mut out, 0);
    Ok(out)
}

struct Cursor<'a>(&'a [u8]);

impl<'a> Cursor<'a> {
    fn take(&mut self, n: usize) -> Result<&'a [u8]> {
        if self.0.len() < n {
            return Err(err!("not a .dkmod: the archive is cut short"));
        }
        let (a, b) = self.0.split_at(n);
        self.0 = b;
        Ok(a)
    }
    fn u16(&mut self) -> Result<u16> {
        Ok(u16::from_le_bytes(self.take(2)?.try_into().unwrap()))
    }
    fn u32(&mut self) -> Result<u32> {
        Ok(u32::from_le_bytes(self.take(4)?.try_into().unwrap()))
    }
}

/// The entries (name, bytes) of an archive in directory order; every size and checksum is checked.
pub fn read(bytes: &[u8]) -> Result<Vec<(String, Vec<u8>)>> {
    let tail = bytes.len().saturating_sub(22 + 65535);
    let end = (tail..bytes.len().saturating_sub(21))
        .rev()
        .find(|&i| bytes[i..i + 4] == END.to_le_bytes())
        .ok_or_else(|| err!("not a .dkmod: no zip directory"))?;
    let mut c = Cursor(&bytes[end + 4..]);
    let (_, _, _, count, central_len, start) =
        (c.u16()?, c.u16()?, c.u16()?, c.u16()?, c.u32()?, c.u32()?);
    let (start, central_len) = (start as usize, central_len as usize);
    if start.checked_add(central_len).is_none_or(|e| e > end) {
        return Err(err!("not a .dkmod: the zip directory is out of range"));
    }
    let mut dir = Cursor(&bytes[start..start + central_len]);
    let (mut out, mut total) = (Vec::new(), 0u64);
    for _ in 0..count {
        if dir.u32()? != CENTRAL {
            return Err(err!("not a .dkmod: bad directory entry"));
        }
        let (_made, _need, flags, method, _time, _date) = (
            dir.u16()?,
            dir.u16()?,
            dir.u16()?,
            dir.u16()?,
            dir.u16()?,
            dir.u16()?,
        );
        let (crc, csize, size) = (dir.u32()?, dir.u32()? as usize, dir.u32()? as u64);
        let (name_len, extra, comment) = (dir.u16()?, dir.u16()?, dir.u16()?);
        let _ = (dir.u16()?, dir.u16()?, dir.u32()?);
        let offset = dir.u32()? as usize;
        let name = std::str::from_utf8(dir.take(name_len as usize)?)
            .map_err(|_| err!("not a .dkmod: a file name is not UTF-8"))?
            .to_string();
        dir.take(extra as usize + comment as usize)?;
        if flags & 1 != 0 {
            return Err(err!("{name}: encrypted entries are not supported"));
        }
        if size > MAX_ENTRY || {
            total += size;
            total > MAX_TOTAL
        } {
            return Err(err!(
                "{name}: the archive inflates to more than a .dkmod may hold"
            ));
        }
        let mut local = Cursor(
            bytes
                .get(offset..)
                .ok_or_else(|| err!("{name}: bad offset"))?,
        );
        if local.u32()? != LOCAL {
            return Err(err!("{name}: bad local header"));
        }
        local.take(22)?;
        let (n, x) = (local.u16()? as usize, local.u16()? as usize);
        local.take(n + x)?;
        let packed = local.take(csize)?;
        let data = match method {
            0 => packed.to_vec(),
            8 => {
                let mut v = Vec::new();
                DeflateDecoder::new(packed)
                    .take(MAX_ENTRY + 1)
                    .read_to_end(&mut v)
                    .map_err(|e| err!("{name}: {e}"))?;
                v
            }
            m => return Err(err!("{name}: compression method {m} is not supported")),
        };
        if data.len() as u64 != size || crc32(&data) != crc {
            return Err(err!("{name}: the entry does not match its zip checksum"));
        }
        out.push((name, data));
    }
    Ok(out)
}
