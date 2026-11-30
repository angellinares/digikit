//! Leased access to a file in the digikit store, via the optional image info
//! table. The store owns the extent while a reader holds a lease.

use crate::core_api::CoreApi;
use dkrt_sdk::{DkrtStoreFile, E_READ};

const NAME: &[u8] = b"store_reader_info";
const MAGIC: u32 = 0x444b_5352;
const VERSION: u32 = 1;
const SECTOR_BYTES: usize = 512;

type Open = unsafe extern "C" fn(*const u8, *mut DkrtStoreFile) -> i32;
type Read = unsafe extern "C" fn(*const DkrtStoreFile, u32, u32, *mut u8) -> i32;
type Close = unsafe extern "C" fn(i32);

#[repr(C)]
struct Info {
    magic: u32,
    version: u32,
    open: Option<Open>,
    read: Option<Read>,
    close: Option<Close>,
}

#[derive(Clone, Copy)]
pub struct StoreReader {
    open: Open,
    read: Read,
    close: Close,
}

#[repr(align(16))]
pub struct Sector([u8; SECTOR_BYTES]);

impl Sector {
    pub const fn zeroed() -> Self {
        Self([0; SECTOR_BYTES])
    }

    pub fn bytes(&self) -> &[u8; SECTOR_BYTES] {
        &self.0
    }
}

pub struct Lease {
    reader: StoreReader,
    id: i32,
    file: DkrtStoreFile,
}

impl StoreReader {
    /// # Safety
    /// A present image info entry must point to the table described by its
    /// magic and version. Use the reader from the task that owns card reads.
    pub unsafe fn from_info<C: CoreApi>(core: &C) -> Option<Self> {
        if cfg!(not(target_pointer_width = "32")) {
            return None;
        }
        Self::from_table(core.info(dkneeds::keys::name_hash_bytes(NAME)))
    }

    /// The reader of a `store_reader_info` table (null: none). `from_info` gives it the table of the image; a host test gives its own.
    ///
    /// # Safety
    /// A non-null `table` points to a table laid out as `store_reader_info` of the running target, valid for as long as the reader is used.
    pub unsafe fn from_table(table: *const u32) -> Option<Self> {
        if table.is_null() || table.read() != MAGIC || table.add(1).read() != VERSION {
            return None;
        }
        let info = &*table.cast::<Info>();
        Some(Self {
            open: info.open?,
            read: info.read?,
            close: info.close?,
        })
    }

    pub fn lease(&self, path: &core::ffi::CStr) -> Result<Lease, i32> {
        let mut file = DkrtStoreFile {
            first: 0,
            size: 0,
            sha: [0; 32],
        };
        let id = unsafe { (self.open)(path.as_ptr().cast(), &mut file) };
        if id > 0 {
            Ok(Lease {
                reader: *self,
                id,
                file,
            })
        } else if id == 0 {
            Err(E_READ)
        } else {
            Err(id)
        }
    }
}

impl Lease {
    pub fn size(&self) -> u32 {
        self.file.size
    }

    pub fn read(&self, sector: u32, dst: &mut Sector) -> Result<(), i32> {
        match unsafe { (self.reader.read)(&self.file, sector, 1, dst.0.as_mut_ptr()) } {
            0 => Ok(()),
            error => Err(error),
        }
    }
}

impl Drop for Lease {
    fn drop(&mut self) {
        unsafe { (self.reader.close)(self.id) }
    }
}
