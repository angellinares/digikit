//! The app icon: the page sends the DigiKit mark as PNG bytes in the current theme's colours.

use tauri::ipc::InvokeBody;

const MAX_PNG: usize = 4 * 1024 * 1024;

/// Set the app icon (Dock and Cmd-Tab on macOS, window icon elsewhere). The request body is the raw PNG.
#[tauri::command]
pub fn app_set_icon(app: tauri::AppHandle, request: tauri::ipc::Request<'_>) -> Result<(), String> {
    let InvokeBody::Raw(png) = request.body() else {
        return Err("app_set_icon expects raw PNG bytes".into());
    };
    if png.is_empty() || png.len() > MAX_PNG {
        return Err(format!(
            "icon must be 1 to {MAX_PNG} bytes, got {}",
            png.len()
        ));
    }
    set(&app, png.clone())
}

#[cfg(target_os = "macos")]
fn set(app: &tauri::AppHandle, png: Vec<u8>) -> Result<(), String> {
    use objc2::{AllocAnyThread, MainThreadMarker, rc::Retained};
    use objc2_app_kit::{NSApplication, NSImage};
    use objc2_foundation::NSData;

    app.run_on_main_thread(move || {
        let Some(mtm) = MainThreadMarker::new() else {
            return;
        };
        let data = NSData::with_bytes(&png);
        let image: Option<Retained<NSImage>> = NSImage::initWithData(NSImage::alloc(), &data);
        match image {
            Some(image) => unsafe {
                NSApplication::sharedApplication(mtm).setApplicationIconImage(Some(&image))
            },
            None => eprintln!("app_set_icon: the PNG did not decode"),
        }
    })
    .map_err(|e| e.to_string())
}

#[cfg(not(target_os = "macos"))]
fn set(app: &tauri::AppHandle, png: Vec<u8>) -> Result<(), String> {
    use tauri::Manager;

    let image = tauri::image::Image::from_bytes(&png).map_err(|e| e.to_string())?;
    for window in app.webview_windows().values() {
        window.set_icon(image.clone()).map_err(|e| e.to_string())?;
    }
    Ok(())
}
