// What the library lists of a module without building it: the summary patchkit makes of a manifest (`module_summary.rs`). A repository module comes
// from the desktop's `lib_manifests`, an imported package from `pk_dkmod_read` (`DkmodInfo.manifest`); both are the same Rust parse.

/** A service the manifest asks for and the least version it accepts (`major.minor.patch`). */
export interface ManifestNeed {
  service: string;
  min_version: string;
}

export interface ModuleManifest {
  id: string;
  version: string;
  /** `[module] type`: machine, fx, raw, service or framework. */
  type: string;
  /** `[module] ports` (`<device>-<firmware>`): the devices the module is for; empty means any device. */
  ports: string[];
  needs: ManifestNeed[];
  /** `[module] requires`: the platform modules (ids such as `core/usb-bulk`) the firmware image must carry. */
  requires: string[];
  /** Loaded at run time from the card (a `.dkm` or `.dks`), not patched in. */
  runtime: boolean;
}

/** The device ids of a manifest's ports (`dn2-1.12` is device `dn2`); empty when it lists none (any device). */
export function manifestDevices(m: Pick<ModuleManifest, 'ports'>): string[] {
  return [...new Set(m.ports.map((p) => p.split('-')[0]!))];
}
