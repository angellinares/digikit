//! The service-facing half of the resident picker slot. No firmware calls run under the owner.
use dkrt_svc_rt::ImportCore;

#[repr(C)]
pub struct Offer {
    label: [u8; 16],
    generation: u32,
    selected: u32,
}

#[no_mangle]
pub unsafe extern "C" fn machines_peer_picker(
    event: u32,
    track: u32,
    generation: u32,
    out: *mut Offer,
) -> u32 {
    crate::DK_SVC_OWNER
        .with(|machines| {
            if event == 0 {
                if !out.is_null() {
                    if let Some((label, generation, selected)) =
                        machines.peer_offer(&ImportCore, track)
                    {
                        out.write(Offer {
                            label,
                            generation,
                            selected: u32::from(selected),
                        });
                        return 1;
                    }
                }
                0
            } else if event == 1 {
                // Use stock cancel so the reserved row is never written into the kit.
                if machines.choose_peer_track(generation, track).is_ok() {
                    1
                } else {
                    2
                }
            } else {
                if machines.choose_stock_track(track).is_ok() {
                    0
                } else {
                    2
                }
            }
        })
        .unwrap_or(if event == 1 { 2 } else { 0 })
}
