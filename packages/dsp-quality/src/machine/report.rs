//! Collect the machine baseline and authored case evidence for the report.

use std::{collections::BTreeMap, path::Path};

use serde_json::{Value, json};
use sharc_native::GenCore;

use super::{
    baseline::Baseline,
    cases::{self, MachineCase},
    placement::MachineBuild,
    spec::MachineSpec,
};
use crate::{
    QualityModule,
    progress::{CasePlan, Observer, Progress, Stage, case_id},
    report::RigFile,
    source::core,
};

struct Profile {
    spec: MachineSpec,
    built: MachineBuild,
    core: &'static GenCore,
}

impl Profile {
    fn load(module: &QualityModule, device: &str) -> Result<Self, String> {
        let spec = MachineSpec::load(module.root(), module.dir(), module.id(), device)?
            .ok_or_else(|| format!("{} has no render entry for {device}.", module.id()))?;
        let built = MachineBuild::load(module.root(), &spec)?;
        Ok(Self {
            spec,
            built,
            core: core(device)?,
        })
    }
}

struct ScheduledCase<'a> {
    plan: CasePlan,
    case: &'a Result<MachineCase, String>,
    dir: &'a Path,
}

impl ScheduledCase<'_> {
    fn run(
        self,
        profiles: &BTreeMap<&str, Result<Profile, String>>,
        progress: &mut Observer<'_>,
    ) -> Value {
        let plan = self.plan;
        progress.start_case(&plan.id);
        let mut result = json!({
            "case": plan.name, "device": plan.device, "tap": plan.tap, "status": "error", "checks": [],
        });
        match self.case {
            Err(message) => result["message"] = json!(message),
            Ok(case) => {
                let device = plan.device.as_deref();
                match device.and_then(|d| profiles.get(d)) {
                    Some(Ok(Profile { spec, built, core })) => {
                        result = case.run(self.dir, spec, built, core, progress, &plan.id);
                    }
                    Some(Err(message)) => {
                        result["message"] = json!(message);
                        result["settings"] = case.settings().clone();
                    }
                    None => {
                        result["message"] = json!(
                            device.map_or("No device selected.", |_| "Unsupported rig device.")
                        );
                        result["settings"] = case.settings().clone();
                    }
                }
            }
        }
        progress.finish_case(&plan.id, &result);
        result
    }
}

pub(crate) fn run(
    module: &QualityModule,
    report: &mut Value,
    progress: &mut Observer<'_>,
) -> Result<Vec<Value>, String> {
    let files = RigFile::load_all(module, cases::parse)?;
    let mut schedules = Vec::new();
    for file in &files {
        let mut schedule = Vec::new();
        if let Ok(cases) = &file.cases {
            for (index, (name, case)) in cases.iter().enumerate() {
                let case_data = case.as_ref().ok();
                let devices = case_data
                    .and_then(MachineCase::requested_devices)
                    .unwrap_or_else(|| module.devices());
                let mut seen = std::collections::BTreeSet::new();
                let devices = devices
                    .iter()
                    .filter(|device| seen.insert(device.as_str()))
                    .map(|device| Some(device.as_str()))
                    .chain(devices.is_empty().then_some(None));
                for device in devices {
                    let id = case_id(
                        &format!("{}@{}", file.path, device.unwrap_or("none")),
                        index,
                    );
                    let plan = CasePlan {
                        id,
                        name: name.clone(),
                        device: device.map(str::to_owned),
                        tap: case_data.map(|case| case.tap().to_owned()),
                        total_blocks: case_data.and_then(|case| case.total_blocks().ok()),
                        check_names: case_data.map(MachineCase::check_names).unwrap_or_default(),
                    };
                    schedule.push(ScheduledCase {
                        plan,
                        case,
                        dir: &file.fixture_dir,
                    });
                }
            }
        }
        schedules.push(schedule);
    }
    progress.emit(|| Progress::CaseList {
        section: Stage::ModuleChecks,
        cases: schedules
            .iter()
            .flatten()
            .map(|case| case.plan.clone())
            .collect(),
    });
    let profiles: BTreeMap<_, _> = module
        .devices()
        .iter()
        .map(|device| (device.as_str(), Profile::load(module, device)))
        .collect();
    report["provenance"]["rigProfiles"] = json!(
        profiles
            .iter()
            .filter_map(|(device, profile)| {
                profile.as_ref().ok().map(|profile| {
                    json!({
                        "device": device, "coreImage": profile.core.image
                    })
                })
            })
            .collect::<Vec<_>>()
    );

    progress.stage(Stage::Baseline);
    report["baseline"] = baseline(module, &profiles, progress)
        .unwrap_or_else(|message| json!({"status": "error", "cases": [], "message": message}));
    progress.stage(Stage::ModuleChecks);
    Ok(files
        .iter()
        .zip(schedules)
        .map(|(file, schedule)| {
            let cases = schedule
                .into_iter()
                .map(|case| case.run(&profiles, progress))
                .collect::<Vec<_>>();
            file.report(file.cases.as_ref().map(|_| cases).map_err(Clone::clone))
        })
        .collect())
}

fn baseline(
    module: &QualityModule,
    profiles: &BTreeMap<&str, Result<Profile, String>>,
    progress: &mut Observer<'_>,
) -> Result<Value, String> {
    let matrix = Baseline::load(module.root())?;
    let suites = module
        .devices()
        .iter()
        .map(|device| {
            let profile = profiles[device.as_str()].as_ref().map_err(Clone::clone)?;
            Ok((profile, matrix.cases(&profile.spec)?))
        })
        .collect::<Vec<Result<_, String>>>();
    progress.emit(|| Progress::CaseList {
        section: Stage::Baseline,
        cases: suites
            .iter()
            .filter_map(|suite| suite.as_ref().ok())
            .flat_map(|(profile, suite)| suite.plans(&profile.spec.device))
            .collect(),
    });
    let mut runs = Vec::new();
    let mut cases = Vec::new();
    let mut errors = Vec::new();
    let mut passed = !suites.is_empty();
    for (device, suite) in module.devices().iter().zip(suites) {
        let suite = suite.and_then(|(profile, suite)| {
            suite.run(&profile.spec, &profile.built, profile.core, progress)
        });
        let mut result = suite.unwrap_or_else(|message| {
            errors.push(format!("{device}: {message}"));
            json!({
                "status": "error", "device": device, "message": message, "cases": [],
            })
        });
        passed &= result["status"] == "pass";
        if let Some(results) = result.get_mut("cases").and_then(Value::as_array_mut) {
            cases.append(results);
        }
        result
            .as_object_mut()
            .expect("suite report is an object")
            .remove("cases");
        runs.push(result);
    }
    let mut result = json!({
        "status": if passed { "pass" } else { "fail" },
        "file": super::baseline::FILE,
        "profiles": runs,
        "cases": cases,
    });
    if !errors.is_empty() {
        result["message"] = json!(errors.join("\n"));
    }
    Ok(result)
}
