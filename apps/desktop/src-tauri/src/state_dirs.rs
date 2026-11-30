//! The folders the app writes to. A run from a checkout keeps them under the checkout's `out/`; a packaged app keeps them in the system's
//! app data folder (what the user would miss) and app cache folder (what can be made again).
use std::path::PathBuf;

#[derive(Clone, Debug)]
enum Base {
    Checkout(PathBuf),
    App { data: PathBuf, cache: PathBuf },
}

#[derive(Clone, Debug)]
pub struct StateDirs {
    base: Base,
}

impl StateDirs {
    /// The checkout wins; without one both app folders are needed.
    pub fn new(
        checkout: Option<PathBuf>,
        data: Option<PathBuf>,
        cache: Option<PathBuf>,
    ) -> Option<Self> {
        let base = match (checkout, data, cache) {
            (Some(root), _, _) => Base::Checkout(root),
            (None, Some(data), Some(cache)) => Base::App { data, cache },
            _ => return None,
        };
        Some(Self { base })
    }

    /// `checkout` below the checkout's root, `app` below the data folder.
    fn data(&self, checkout: &str, app: &str) -> PathBuf {
        match &self.base {
            Base::Checkout(root) => root.join(checkout),
            Base::App { data, .. } => data.join(app),
        }
    }

    /// `checkout` below the checkout's root, `app` below the cache folder.
    fn cache(&self, checkout: &str, app: &str) -> PathBuf {
        match &self.base {
            Base::Checkout(root) => root.join(checkout),
            Base::App { cache, .. } => cache.join(app),
        }
    }

    /// The run folder: the control socket, cards, opened firmware.
    pub fn run(&self) -> PathBuf {
        self.data("out/native/run", "run")
    }

    /// Exported diagnostics reports.
    pub fn diagnostics(&self) -> PathBuf {
        self.data("out/native/diagnostics", "diagnostics")
    }

    /// The module library, one folder per device.
    pub fn library(&self) -> PathBuf {
        self.data("out/modules", "library")
    }

    /// The ship maps of prepared firmware images, one folder per device.
    pub fn addrmap(&self) -> PathBuf {
        self.data("out/addrmap", "addrmap")
    }

    /// The report folders of the DSP quality runs.
    pub fn runs(&self) -> PathBuf {
        self.data("out/runs", "runs")
    }

    /// The firmware symbol databases and catalogs, one folder per port.
    pub fn symbols(&self) -> PathBuf {
        self.cache("out/firmware", "firmware")
    }

    /// The controller's runtime patch cache.
    pub fn runtime_cache(&self) -> PathBuf {
        self.cache("out/runtime-cache", "runtime-cache")
    }

    /// Where the controller builds +Drive output.
    pub fn plusdrive(&self) -> PathBuf {
        self.data("out/plusdrive", "plusdrive")
    }
}

#[cfg(test)]
mod tests;
