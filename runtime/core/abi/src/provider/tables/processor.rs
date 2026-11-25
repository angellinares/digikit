//! Lifecycle of a processor section owned by a card provider.

use core::ffi::c_void;

use crate::core_api::CoreApi;
use crate::provider::{code, ConsumerId, Enter, Plain, ProcessorPart, Provider};
use dkrt_sdk::{E_BUSY, LOADING, OK};

pub const PROCESSOR_NEWEST: u16 = 1;

#[repr(C)]
pub struct ProcessorV1 {
    pub kind: u32,
    pub check: unsafe extern "C" fn(*mut c_void, *const c_void, u32) -> i32,
    pub stage: unsafe extern "C" fn(*mut c_void, *const c_void, u8, u32, *const u8, u32) -> i32,
    pub activate: unsafe extern "C" fn(*mut c_void, *const c_void, u8) -> i32,
    pub retire: unsafe extern "C" fn(*mut c_void, *const c_void, u8) -> i32,
}

unsafe impl Sync for ProcessorV1 {}

impl ProcessorV1 {
    pub const fn of<P: Provider<C> + ProcessorPart<C>, C: CoreApi + 'static>() -> Self {
        Self::of_in::<P, C, Plain>()
    }

    pub const fn of_in<P: Provider<C> + ProcessorPart<C>, C: CoreApi + 'static, G: Enter<P>>(
    ) -> Self {
        Self {
            kind: P::KIND,
            check: check::<P, C, G>,
            stage: stage::<P, C, G>,
            activate: activate::<P, C, G>,
            retire: retire::<P, C, G>,
        }
    }
}

unsafe extern "C" fn check<P: ProcessorPart<C>, C: CoreApi, G: Enter<P>>(
    instance: *mut c_void,
    core: *const c_void,
    bytes: u32,
) -> i32 {
    G::enter(instance, E_BUSY, |p| {
        code(p.check_processor(&*(core as *const C), bytes))
    })
}

unsafe extern "C" fn stage<P: ProcessorPart<C>, C: CoreApi, G: Enter<P>>(
    instance: *mut c_void,
    core: *const c_void,
    owner: u8,
    key: u32,
    bytes: *const u8,
    length: u32,
) -> i32 {
    G::enter(instance, E_BUSY, |p| {
        let bytes = core::slice::from_raw_parts(bytes, length as usize);
        code(p.stage_processor(&*(core as *const C), ConsumerId::new(owner), key, bytes))
    })
}

unsafe extern "C" fn activate<P: ProcessorPart<C>, C: CoreApi, G: Enter<P>>(
    instance: *mut c_void,
    core: *const c_void,
    owner: u8,
) -> i32 {
    G::enter(instance, LOADING, |p| {
        match p.activate_processor(&*(core as *const C), ConsumerId::new(owner)) {
            Ok(true) => OK,
            Ok(false) => LOADING,
            Err(error) => error,
        }
    })
}

unsafe extern "C" fn retire<P: ProcessorPart<C>, C: CoreApi, G: Enter<P>>(
    instance: *mut c_void,
    core: *const c_void,
    owner: u8,
) -> i32 {
    G::enter(instance, LOADING, |p| {
        match p.retire_processor(&*(core as *const C), ConsumerId::new(owner)) {
            Ok(true) => OK,
            Ok(false) => LOADING,
            Err(error) => error,
        }
    })
}
