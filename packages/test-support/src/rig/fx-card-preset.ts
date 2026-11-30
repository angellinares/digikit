export interface FxCardPreset {
  /** Store paths (modules/m0.dkm, etc.) in boot order; every card contains the complete scenario inventory. */
  selection: string[];
  /** UTF-8 settings keys and hex-encoded byte values. */
  settings?: [string, string][];
  /**
   * `true`: no service files on the card, so every module that needs one is refused (machines need machines.dks too). A list of service names (`['fx']`): only
   * those files are left off the card: an effect module in the selection is refused (the fx service is missing), the FX pages stay stock, and the machines load.
   */
  noServices?: boolean | string[];
}
