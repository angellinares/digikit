//! The packed renderer and the packed peer voice meet the loader's provider boundary (the renderer test keeps the loader's DKPR branch covered). No firmware or
//! renderer code executes in this test: its callbacks model acknowledgments.
use super::*;
use crate::package::core_api::RealCore;
use crate::package::fixture_provider::Fixture;
use crate::package::provider_rows::{self, RowSource};
use dkrt_abi::provider::{ConsumerId, ProcessorPart, Provider};

#[derive(Default)]
struct Peer {
    staged: Vec<u8>,
    activate: bool,
    retire: bool,
}

impl Provider<RealCore> for Peer {
    fn start_in(_: &RealCore, slot: &mut core::mem::MaybeUninit<Self>) -> Result<(), i32> {
        slot.write(Self::default());
        Ok(())
    }
}

impl ProcessorPart<RealCore> for Peer {
    const KIND: u32 = dkneeds::peer_renderer::MAGIC;

    fn check_processor(&self, _: &RealCore, _: u32) -> Result<(), i32> {
        Ok(())
    }

    fn stage_processor(
        &mut self,
        _: &RealCore,
        _: ConsumerId,
        _: u32,
        bytes: &[u8],
    ) -> Result<(), i32> {
        self.staged = bytes.to_vec();
        Ok(())
    }

    fn activate_processor(&mut self, _: &RealCore, _: ConsumerId) -> Result<bool, i32> {
        Ok(self.activate)
    }

    fn retire_processor(&mut self, _: &RealCore, _: ConsumerId) -> Result<bool, i32> {
        if self.retire {
            self.staged.clear();
        }
        Ok(self.retire)
    }
}

/// The provider of the packed voices of the peer voice host: the stopgap hands it the whole section, header included.
#[derive(Default)]
struct PeerVoice {
    staged: Vec<u8>,
    retire: bool,
}

impl Provider<RealCore> for PeerVoice {
    fn start_in(_: &RealCore, slot: &mut core::mem::MaybeUninit<Self>) -> Result<(), i32> {
        slot.write(Self::default());
        Ok(())
    }
}

impl ProcessorPart<RealCore> for PeerVoice {
    const KIND: u32 = dkneeds::peer_voice::MAGIC;

    fn check_processor(&self, _: &RealCore, _: u32) -> Result<(), i32> {
        Ok(())
    }

    fn stage_processor(
        &mut self,
        _: &RealCore,
        _: ConsumerId,
        _: u32,
        bytes: &[u8],
    ) -> Result<(), i32> {
        self.staged = bytes.to_vec();
        Ok(())
    }

    fn activate_processor(&mut self, _: &RealCore, _: ConsumerId) -> Result<bool, i32> {
        Ok(true)
    }

    fn retire_processor(&mut self, _: &RealCore, _: ConsumerId) -> Result<bool, i32> {
        if self.retire {
            self.staged.clear();
        }
        Ok(self.retire)
    }
}

// Restore the default test provider even if an assertion fails.
struct MachineRow;
impl Drop for MachineRow {
    fn drop(&mut self) {
        unsafe {
            provider_rows::remove(MAX_MODULES);
            provider_rows::add(
                MAX_MODULES + PROVIDER_MAX - 1,
                crate::package::handlers::test_seams::machines_row(),
                Some(200),
            );
        }
    }
}

#[test]
fn a_packed_peer_renderer_requires_the_matching_device_and_waits_for_its_provider() {
    let artifact = read(
        &repo().join("dist/modules/st/peer-machine.dkm"),
        "pnpm nx:pilot run test/peer-machine:pack",
    );
    let at = be(&artifact, dkneeds::H_DSP_OFF) as usize;
    let end = at + be(&artifact, dkneeds::H_DSP_SIZE) as usize;
    let expected = artifact[at + dkneeds::peer_renderer::HEADER_BYTES..end].to_vec();
    let _g = clean();
    let mut peer = Peer::default();
    unsafe {
        let _ = services();
        provider_rows::remove(MAX_MODULES + PROVIDER_MAX - 1);
        let _restore = MachineRow;
        let row = Fixture::of::<Peer>("machines").processor::<Peer>().row();
        let source = RowSource {
            row,
            instance: (&mut peer as *mut Peer).cast(),
            extent: 0..usize::MAX,
        };
        assert_eq!(provider_rows::add(MAX_MODULES, source, Some(200)), OK);
        let mut loader = loader_of(Init::Ok, artifact);
        let mut checked = Checked::empty();
        assert_eq!(
            loader.check_head(PATH.as_ptr(), Slot::Free, &mut checked),
            OK
        );
        assert_eq!(loader.check_body(&mut checked), E_DSP_DEVICE);
        loader.p = FakePlatform::new(profiles::ST);
        assert_eq!(loader.check_body(&mut checked), OK);
        assert_eq!(loader.stage_processor(0, &checked), OK);
        assert_eq!(peer.staged, expected);
        loader.package_start_dsp(PackageId(0));
        assert!(loader.advance_processor(services()).is_none());
        peer.activate = true;
        assert!(matches!(
            loader.advance_processor(services()),
            Some(ProcessorEvent::Finished(0, OK))
        ));
        assert!(!loader.package_retire_ready(PackageId(0)));
        assert_eq!(peer.staged, expected);
        peer.retire = true;
        assert!(loader.package_retire_ready(PackageId(0)));
        assert!(peer.staged.is_empty());
    }
}

#[test]
fn a_dropped_consumer_keeps_its_processor_job_until_the_provider_acknowledges() {
    let artifact = read(
        &repo().join("dist/modules/st/peer-voice.dkm"),
        "pnpm nx:pilot run test/peer-voice:pack",
    );
    let _g = clean();
    let mut peer = PeerVoice::default();
    unsafe {
        let _ = services();
        provider_rows::remove(MAX_MODULES + PROVIDER_MAX - 1);
        let _restore = MachineRow;
        let row = Fixture::of::<PeerVoice>("machines")
            .processor::<PeerVoice>()
            .row();
        let source = RowSource {
            row,
            instance: (&mut peer as *mut PeerVoice).cast(),
            extent: 0..usize::MAX,
        };
        assert_eq!(provider_rows::add(MAX_MODULES, source, Some(200)), OK);
        let mut loader = loader_of(Init::Ok, artifact);
        loader.p = FakePlatform::new(profiles::ST);
        let mut checked = Checked::empty();
        assert_eq!(
            loader.check_head(PATH.as_ptr(), Slot::Free, &mut checked),
            OK
        );
        assert_eq!(loader.check_body(&mut checked), OK);
        assert_eq!(loader.stage_processor(0, &checked), OK);
        // the provider answers LOADING: the job stays held
        loader.processor_dropped(0);
        assert!(loader.processor_held(0));
        assert!(loader.advance_processor(services()).is_none());
        assert!(loader.processor_held(0));
        // a new stage for the record refuses while the job is present
        assert_eq!(loader.stage_processor(0, &checked), E_BUSY);
        peer.retire = true;
        assert!(loader.advance_processor(services()).is_none());
        assert!(!loader.processor_held(0));
    }
}

#[test]
fn a_packed_peer_voice_reaches_its_provider_whole_after_the_stopgap_check() {
    let artifact = read(
        &repo().join("dist/modules/st/peer-voice.dkm"),
        "pnpm nx:pilot run test/peer-voice:pack",
    );
    let at = be(&artifact, dkneeds::H_DSP_OFF) as usize;
    let end = at + be(&artifact, dkneeds::H_DSP_SIZE) as usize;
    let expected = artifact[at..end].to_vec();
    assert!(dkneeds::peer_voice::has_magic(&expected));
    let _g = clean();
    let mut peer = PeerVoice::default();
    unsafe {
        let _ = services();
        provider_rows::remove(MAX_MODULES + PROVIDER_MAX - 1);
        let _restore = MachineRow;
        let row = Fixture::of::<PeerVoice>("machines")
            .processor::<PeerVoice>()
            .row();
        let source = RowSource {
            row,
            instance: (&mut peer as *mut PeerVoice).cast(),
            extent: 0..usize::MAX,
        };
        assert_eq!(provider_rows::add(MAX_MODULES, source, Some(200)), OK);
        let mut loader = loader_of(Init::Ok, artifact);
        let mut checked = Checked::empty();
        assert_eq!(
            loader.check_head(PATH.as_ptr(), Slot::Free, &mut checked),
            OK
        );
        // another device's voice is refused, this device's accepted
        assert_eq!(loader.check_body(&mut checked), E_DSP_DEVICE);
        loader.p = FakePlatform::new(profiles::ST);
        assert_eq!(loader.check_body(&mut checked), OK);
        assert_eq!(loader.stage_processor(0, &checked), OK);
        assert_eq!(peer.staged, expected);
    }
}
