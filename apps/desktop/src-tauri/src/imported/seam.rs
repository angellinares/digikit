//! The seam between the page and the commands: the real handlers behind the real IPC layer of Tauri's test runtime, called with the
//! arguments `ui/src/host/tauri-host.ts` sends (JSON for the named arguments, a raw body plus the `x-name` header for `imported_keep`).
//! The app data folder and the Trash both come from `HOME`, which the test points at a scratch folder.
use std::path::PathBuf;

use tauri::ipc::{CallbackFn, InvokeBody, InvokeResponseBody};
use tauri::test::{INVOKE_KEY, get_ipc_response, mock_builder, mock_context, noop_assets};
use tauri::webview::InvokeRequest;

fn request(cmd: &str, body: InvokeBody, name: Option<&str>) -> InvokeRequest {
    let mut headers = tauri::http::HeaderMap::new();
    if let Some(name) = name {
        headers.insert("x-name", name.parse().unwrap());
    }
    InvokeRequest {
        cmd: cmd.into(),
        callback: CallbackFn(0),
        error: CallbackFn(1),
        url: "tauri://localhost".parse().unwrap(),
        body,
        headers,
        invoke_key: INVOKE_KEY.into(),
    }
}

fn json(response: Result<InvokeResponseBody, serde_json::Value>) -> serde_json::Value {
    match response.expect("the command answered with an error") {
        InvokeResponseBody::Json(text) => serde_json::from_str(&text).unwrap(),
        InvokeResponseBody::Raw(_) => panic!("raw answer"),
    }
}

#[test]
fn import_lists_then_remove_moves_to_the_trash_through_the_ipc_layer() {
    let root = std::env::temp_dir().join(format!("digi-seam-{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&root);
    let (home, folder) = (root.join("home"), root.join("imported"));
    std::fs::create_dir_all(&home).unwrap();
    std::fs::create_dir_all(&folder).unwrap();
    // SAFETY: this is the only test that sets the environment, before any thread of it starts.
    unsafe { std::env::set_var("HOME", &home) };

    let app = mock_builder()
        .invoke_handler(tauri::generate_handler![
            super::app_edition,
            super::imported_folder,
            super::imported_set_folder,
            super::imported_scan,
            super::imported_read,
            super::imported_keep,
            super::imported_remove,
            crate::library::lib_manifests,
            crate::toolchain::toolchain_file,
        ])
        .build(mock_context(noop_assets()))
        .unwrap();
    let webview = tauri::WebviewWindowBuilder::new(&app, "main", Default::default())
        .build()
        .unwrap();
    let call = |cmd: &str, body: InvokeBody, name: Option<&str>| {
        get_ipc_response(&webview, request(cmd, body, name))
    };
    let named = |args: serde_json::Value| InvokeBody::Json(args);

    // the edition and the repository's module ids (the import's duplicate check) reach the page
    assert_eq!(
        json(call("app_edition", named(serde_json::json!({})), None))["listsRepoModules"],
        cfg!(feature = "repo-modules")
    );
    if cfg!(feature = "repo-modules") {
        let list = json(call("lib_manifests", named(serde_json::json!({})), None));
        assert!(!list.as_array().unwrap().is_empty(), "no manifests: {list}");
    }
    // a name that is no toolchain file is refused, not served
    assert!(
        call(
            "toolchain_file",
            named(serde_json::json!({ "name": "../Cargo.toml" })),
            None
        )
        .is_err()
    );

    // the chosen folder is kept and used
    let set = json(call(
        "imported_set_folder",
        named(serde_json::json!({ "path": folder.display().to_string() })),
        None,
    ));
    assert_eq!(set["path"], folder.display().to_string());
    assert_eq!(set["custom"], true);
    assert_eq!(
        json(call("imported_folder", named(serde_json::json!({})), None))["path"],
        folder.display().to_string()
    );

    // Import: the raw bytes arrive in the folder under the (percent-encoded) name, and the scan lists them
    let bytes = b"PK\x03\x04 a small package".to_vec();
    let kept = json(call(
        "imported_keep",
        InvokeBody::Raw(bytes.clone()),
        Some("small%20pack.dkmod"),
    ));
    assert_eq!(kept, "small pack.dkmod");
    assert_eq!(
        std::fs::read(folder.join("small pack.dkmod")).unwrap(),
        bytes
    );
    let listed = json(call("imported_scan", named(serde_json::json!({})), None));
    assert_eq!(listed[0]["path"], "small pack.dkmod");
    assert_eq!(listed[0]["size"], bytes.len());
    assert_eq!(listed.as_array().unwrap().len(), 1);
    match call(
        "imported_read",
        named(serde_json::json!({ "name": "small pack.dkmod" })),
        None,
    )
    .unwrap()
    {
        InvokeResponseBody::Raw(read) => assert_eq!(read, bytes),
        InvokeResponseBody::Json(_) => panic!("the file came back as JSON"),
    }

    // Remove: the file leaves the folder and is in the Trash, not deleted
    json(call(
        "imported_remove",
        named(serde_json::json!({ "name": "small pack.dkmod" })),
        None,
    ));
    assert!(!folder.join("small pack.dkmod").exists());
    assert_eq!(
        json(call("imported_scan", named(serde_json::json!({})), None))
            .as_array()
            .unwrap()
            .len(),
        0
    );
    let trash: PathBuf = if cfg!(target_os = "macos") {
        home.join(".Trash")
    } else {
        home.join(".local/share/Trash/files")
    };
    if cfg!(any(target_os = "macos", target_os = "linux")) {
        assert_eq!(
            std::fs::read(trash.join("small pack.dkmod")).unwrap(),
            bytes
        );
    }
    let _ = std::fs::remove_dir_all(&root);
}
